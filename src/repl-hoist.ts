/**
 * Prepares a cell for the persistent REPL scope (docs/features/tool-loop.md, section 2b):
 *
 * - Top-level declarations become re-declarable: `let`/`const` become `var`, and `class X …{}`
 *   becomes `var X = class X …{};`. Node's REPL keeps top-level lexical bindings, so
 *   `let app = …` in a second cell would throw "Identifier 'app' has already been declared".
 * - A `return` outside any function ends the cell and gives it its value, as in a function body:
 *   the cell runs in a labeled block, and `return x` becomes `{ __cellValue = (x); break
 *   __cell; }`. The block keeps `var` bindings in the shared scope, which a wrapper function
 *   would not.
 *
 * A small scanner, not a parser: it tracks strings, template literals (with nested `${}`),
 * comments, regular expression literals, and brackets with what opened them (a function body or
 * a plain block). When it cannot tell, it leaves the text as it is (the cell then behaves as
 * before this rewrite).
 */
const regexAfterWords = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "case",
  "do",
  "else",
  "await",
  "yield",
]);
/** A newline after one of these continues the expression (no statement starts there). */
const continuing = new Set("=+-*/%,(.[?:&|!<>^~".split(""));
/** A line starting with one of these continues the previous line's expression. */
const continuesFromNextLine = new Set(".?,=+-*/%&|^<>(:[`".split(""));
/** `(…) {` after these opens a block; after any other word (a function or method name) a body. */
const blockOwners = new Set(["if", "for", "while", "switch", "catch", "with"]);
const blockWords = new Set(["else", "try", "finally", "do"]);
const identifierStart = /[A-Za-z_$\u0080-￿]/;
const identifierPart = /[A-Za-z0-9_$\u0080-￿]/;

type Last = { kind: "punct" | "word" | "value"; text: string };
/** "(" "[" "`" "${", "block" (a statement block), "body" (a function body), "other" (an object or class). */
type Open = { kind: string; owner?: string };

export function hoistDeclarations(code: string): string {
  let out = "";
  let i = 0;
  const stack: Open[] = [];
  let last: Last | undefined;
  let newlineSince = false;
  // The word before the "(" that the last ")" closed: `if (…)` versus `f(…)`.
  let parenOwner: string | undefined;
  // A rewritten class whose body brace has not opened (-1) or is open at this stack depth.
  let classBody: number | undefined;
  // A rewritten `return` whose expression is still open, at this stack depth.
  let pendingReturn: { depth: number; start: number } | undefined;
  let returned = false;
  const atTop = () => stack.length === 0;
  const inFunction = () => stack.some((open) => open.kind === "body");
  const statementStart = (topOnly: boolean) => {
    if (topOnly && !atTop()) return false;
    if (!last) return true;
    if (last.kind === "punct" && [";", "}", "{"].includes(last.text))
      return true;
    if (
      last.kind === "punct" &&
      last.text === ")" &&
      blockOwners.has(parenOwner ?? "")
    )
      return true;
    if (last.kind === "word" && blockWords.has(last.text)) return true;
    // `case 1: return x` (a return cannot follow a ternary's or an object's colon).
    if (!topOnly && last.kind === "punct" && last.text === ":") return true;
    if (!newlineSince) return false;
    return !(last.kind === "punct" && continuing.has(last.text));
  };
  const regexAllowed = () =>
    !last ||
    (last.kind === "punct" && !")]}".includes(last.text)) ||
    (last.kind === "word" && regexAfterWords.has(last.text));
  const closeReturn = () => {
    if (!pendingReturn) return;
    if (out.slice(pendingReturn.start).trim() === "") out += "undefined";
    out += "); break __cell; }";
    pendingReturn = undefined;
  };
  const opening = (): Open => {
    if (last?.kind === "punct" && last.text === "=>") return { kind: "body" };
    if (last?.kind === "punct" && last.text === ")")
      return { kind: blockOwners.has(parenOwner ?? "") ? "block" : "body" };
    if (last?.kind === "word" && blockWords.has(last.text))
      return { kind: "block" };
    if (statementStart(false)) return { kind: "block" };
    return { kind: "other" };
  };
  while (i < code.length) {
    const char = code[i];
    const next = code[i + 1];
    const inTemplate = stack.at(-1)?.kind === "`";
    if (inTemplate) {
      if (char === "\\") {
        out += char + (next ?? "");
        i += 2;
        continue;
      }
      if (char === "`") {
        stack.pop();
        out += char;
        i++;
        last = { kind: "value", text: "`" };
        newlineSince = false;
        continue;
      }
      if (char === "$" && next === "{") {
        stack.push({ kind: "${" });
        out += "${";
        i += 2;
        last = { kind: "punct", text: "{" };
        newlineSince = false;
        continue;
      }
      out += char;
      i++;
      continue;
    }
    if (char === "\n") {
      // A line end ends a returned expression unless the next line continues it.
      if (pendingReturn && stack.length === pendingReturn.depth) {
        const rest = code.slice(i + 1).match(/^\s*([\s\S])/)?.[1] ?? "";
        const open = out.slice(pendingReturn.start).trim() === "";
        if (
          open ||
          !(
            (last?.kind === "punct" && continuing.has(last.text)) ||
            continuesFromNextLine.has(rest)
          )
        )
          closeReturn();
      }
      newlineSince = true;
      out += char;
      i++;
      continue;
    }
    if (/\s/.test(char)) {
      out += char;
      i++;
      continue;
    }
    if (char === "/" && next === "/") {
      const end = code.indexOf("\n", i);
      const stop = end === -1 ? code.length : end;
      out += code.slice(i, stop);
      i = stop;
      continue;
    }
    if (char === "/" && next === "*") {
      const end = code.indexOf("*/", i + 2);
      const stop = end === -1 ? code.length : end + 2;
      const comment = code.slice(i, stop);
      if (comment.includes("\n")) newlineSince = true;
      out += comment;
      i = stop;
      continue;
    }
    if (char === '"' || char === "'") {
      let j = i + 1;
      while (j < code.length && code[j] !== char && code[j] !== "\n")
        j += code[j] === "\\" ? 2 : 1;
      out += code.slice(i, j + 1);
      i = j + 1;
      last = { kind: "value", text: char };
      newlineSince = false;
      continue;
    }
    if (char === "`") {
      stack.push({ kind: "`" });
      out += char;
      i++;
      continue;
    }
    if (char === "/" && regexAllowed()) {
      let j = i + 1;
      let inClass = false;
      while (j < code.length && code[j] !== "\n") {
        if (code[j] === "\\") {
          j += 2;
          continue;
        }
        if (code[j] === "/" && !inClass) break;
        if (code[j] === "[") inClass = true;
        else if (code[j] === "]") inClass = false;
        j++;
      }
      j++;
      while (j < code.length && identifierPart.test(code[j])) j++;
      out += code.slice(i, j);
      i = j;
      last = { kind: "value", text: "/" };
      newlineSince = false;
      continue;
    }
    if (identifierStart.test(char)) {
      let j = i + 1;
      while (j < code.length && identifierPart.test(code[j])) j++;
      const word = code.slice(i, j);
      const after = code.slice(j).match(/^\s*([\s\S])/)?.[1] ?? "";
      if (statementStart(true)) {
        if (
          word === "const" ||
          (word === "let" && /[A-Za-z_$[{\u0080-￿]/.test(after))
        ) {
          out += "var";
          i = j;
          last = { kind: "word", text: "var" };
          newlineSince = false;
          continue;
        }
        const name = code.slice(j).match(/^\s+([A-Za-z_$][\w$]*)/)?.[1];
        if (word === "class" && name && name !== "extends") {
          out += `var ${name} = class`;
          i = j;
          classBody = -1;
          last = { kind: "word", text: "class" };
          newlineSince = false;
          continue;
        }
      }
      if (
        word === "return" &&
        !pendingReturn &&
        !inFunction() &&
        statementStart(false)
      ) {
        out += "{ __cellValue = (";
        pendingReturn = { depth: stack.length, start: out.length };
        returned = true;
        i = j;
        // Nothing after `return` on its line returns undefined (as after ASI).
        last = { kind: "punct", text: "(" };
        newlineSince = false;
        continue;
      }
      out += word;
      i = j;
      last = { kind: "word", text: word };
      newlineSince = false;
      continue;
    }
    if (/[0-9]/.test(char) || (char === "." && /[0-9]/.test(next ?? ""))) {
      let j = i + 1;
      while (j < code.length && /[\w.]/.test(code[j])) j++;
      out += code.slice(i, j);
      i = j;
      last = { kind: "value", text: "0" };
      newlineSince = false;
      continue;
    }
    if (char === ";" && pendingReturn && stack.length === pendingReturn.depth) {
      closeReturn();
      i++;
      last = { kind: "punct", text: ";" };
      newlineSince = false;
      continue;
    }
    if (char === "(" || char === "[") {
      stack.push({
        kind: char,
        owner: char === "(" && last?.kind === "word" ? last.text : undefined,
      });
    } else if (char === "{") {
      const open = opening();
      if (classBody === -1 && atTop()) classBody = 1;
      stack.push(open);
    } else if (")]}".includes(char)) {
      if (char === "}" && pendingReturn && stack.length === pendingReturn.depth)
        closeReturn();
      const closed = stack.pop();
      if (char === ")") parenOwner = closed?.owner;
      out += char;
      i++;
      last = { kind: "punct", text: char };
      newlineSince = false;
      // The rewritten class expression ends here; `;` keeps a following `(` from calling it.
      if (char === "}" && classBody === 1 && atTop()) {
        out += ";";
        classBody = undefined;
      }
      continue;
    }
    out += char;
    i++;
    // `=>` is one token: a brace after it opens a function body.
    last =
      char === ">" && code[i - 2] === "="
        ? { kind: "punct", text: "=>" }
        : { kind: "punct", text: char };
    newlineSince = false;
  }
  closeReturn();
  return returned
    ? `var __cellValue = undefined; __cell: {\n${out}\n}\n__cellValue`
    : out;
}
