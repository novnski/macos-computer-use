/**
 * Makes a cell's top-level declarations re-declarable in the persistent REPL scope
 * (docs/features/tool-loop.md, section 2b): `let`/`const` become `var`, and `class X …{}`
 * becomes `var X = class X …{};`. Node's REPL keeps top-level lexical bindings, so
 * `let app = …` in a second cell would throw "Identifier 'app' has already been declared".
 *
 * A small scanner, not a parser: it tracks strings, template literals (with nested `${}`),
 * comments, regular expression literals and bracket depth, and rewrites only at a statement
 * start at depth 0. When it cannot tell, it leaves the text as it is (the cell then behaves as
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
const identifierStart = /[A-Za-z_$\u0080-￿]/;
const identifierPart = /[A-Za-z0-9_$\u0080-￿]/;

export function hoistDeclarations(code: string): string {
  let out = "";
  let i = 0;
  // Open brackets; "`" marks a template literal, "${" a template expression.
  const stack: string[] = [];
  // The last significant token: a punctuation character, or "word" / "value" with its text.
  let last: { kind: "punct" | "word" | "value"; text: string } | undefined;
  let newlineSince = false;
  // A rewritten class whose body brace has not opened (-1) or is open at this stack depth.
  let classBody: number | undefined;
  const atTop = () => stack.length === 0;
  const statementStart = () => {
    if (!atTop()) return false;
    if (!last) return true;
    if (last.kind === "punct" && (last.text === ";" || last.text === "}"))
      return true;
    if (!newlineSince) return false;
    return !(last.kind === "punct" && continuing.has(last.text));
  };
  const regexAllowed = () =>
    !last ||
    (last.kind === "punct" && !")]}".includes(last.text)) ||
    (last.kind === "word" && regexAfterWords.has(last.text));
  while (i < code.length) {
    const char = code[i];
    const next = code[i + 1];
    const inTemplate = stack.at(-1) === "`";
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
        stack.push("${");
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
      stack.push("`");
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
      if (statementStart()) {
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
    if ("([{".includes(char)) {
      if (char === "{" && classBody === -1 && atTop()) classBody = 1;
      stack.push(char);
    } else if (")]}".includes(char)) {
      stack.pop();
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
    last = { kind: "punct", text: char };
    newlineSince = false;
  }
  return out;
}
