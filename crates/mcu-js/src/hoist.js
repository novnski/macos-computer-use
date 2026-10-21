// Port of src/repl-hoist.ts, transpiled without dependencies. Keep behavior aligned by E2E.
var regexAfterWords = new Set([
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
  "yield"
]);
var continuing = new Set("=+-*/%,(.[?:&|!<>^~".split(""));
var continuesFromNextLine = new Set(".?,=+-*/%&|^<>(:[`".split(""));
var blockOwners = new Set(["if", "for", "while", "switch", "catch", "with"]);
var blockWords = new Set(["else", "try", "finally", "do"]);
var identifierStart = /[A-Za-z_$\u0080-￿]/;
var identifierPart = /[A-Za-z0-9_$\u0080-￿]/;
function hoistDeclarations(code) {
  let out = "";
  let i = 0;
  const stack = [];
  let last;
  let newlineSince = false;
  let parenOwner;
  let classBody;
  let pendingReturn;
  let returned = false;
  const atTop = () => stack.length === 0;
  const inFunction = () => stack.some((open) => open.kind === "body");
  const statementStart = (topOnly) => {
    if (topOnly && !atTop())
      return false;
    if (!last)
      return true;
    if (last.kind === "punct" && [";", "}", "{"].includes(last.text))
      return true;
    if (last.kind === "punct" && last.text === ")" && blockOwners.has(parenOwner ?? ""))
      return true;
    if (last.kind === "word" && blockWords.has(last.text))
      return true;
    if (!topOnly && last.kind === "punct" && last.text === ":")
      return true;
    if (!newlineSince)
      return false;
    return !(last.kind === "punct" && continuing.has(last.text));
  };
  const regexAllowed = () => !last || last.kind === "punct" && !")]}".includes(last.text) || last.kind === "word" && regexAfterWords.has(last.text);
  const closeReturn = () => {
    if (!pendingReturn)
      return;
    if (out.slice(pendingReturn.start).trim() === "")
      out += "undefined";
    out += "); break __cell; }";
    pendingReturn = undefined;
  };
  const opening = () => {
    if (last?.kind === "punct" && last.text === "=>")
      return { kind: "body" };
    if (last?.kind === "punct" && last.text === ")")
      return { kind: blockOwners.has(parenOwner ?? "") ? "block" : "body" };
    if (last?.kind === "word" && blockWords.has(last.text))
      return { kind: "block" };
    if (statementStart(false))
      return { kind: "block" };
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
    if (char === `
`) {
      if (pendingReturn && stack.length === pendingReturn.depth) {
        const rest = code.slice(i + 1).match(/^\s*([\s\S])/)?.[1] ?? "";
        const open = out.slice(pendingReturn.start).trim() === "";
        if (open || !(last?.kind === "punct" && continuing.has(last.text) || continuesFromNextLine.has(rest)))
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
      const end = code.indexOf(`
`, i);
      const stop = end === -1 ? code.length : end;
      out += code.slice(i, stop);
      i = stop;
      continue;
    }
    if (char === "/" && next === "*") {
      const end = code.indexOf("*/", i + 2);
      const stop = end === -1 ? code.length : end + 2;
      const comment = code.slice(i, stop);
      if (comment.includes(`
`))
        newlineSince = true;
      out += comment;
      i = stop;
      continue;
    }
    if (char === '"' || char === "'") {
      let j = i + 1;
      while (j < code.length && code[j] !== char && code[j] !== `
`)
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
      while (j < code.length && code[j] !== `
`) {
        if (code[j] === "\\") {
          j += 2;
          continue;
        }
        if (code[j] === "/" && !inClass)
          break;
        if (code[j] === "[")
          inClass = true;
        else if (code[j] === "]")
          inClass = false;
        j++;
      }
      j++;
      while (j < code.length && identifierPart.test(code[j]))
        j++;
      out += code.slice(i, j);
      i = j;
      last = { kind: "value", text: "/" };
      newlineSince = false;
      continue;
    }
    if (identifierStart.test(char)) {
      let j = i + 1;
      while (j < code.length && identifierPart.test(code[j]))
        j++;
      const word = code.slice(i, j);
      const after = code.slice(j).match(/^\s*([\s\S])/)?.[1] ?? "";
      if (statementStart(true)) {
        if (word === "const" || word === "let" && /[A-Za-z_$[{\u0080-￿]/.test(after)) {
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
      if (word === "return" && !pendingReturn && !inFunction() && statementStart(false)) {
        out += "{ __cellValue = (";
        pendingReturn = { depth: stack.length, start: out.length };
        returned = true;
        i = j;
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
    if (/[0-9]/.test(char) || char === "." && /[0-9]/.test(next ?? "")) {
      let j = i + 1;
      while (j < code.length && /[\w.]/.test(code[j]))
        j++;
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
        owner: char === "(" && last?.kind === "word" ? last.text : undefined
      });
    } else if (char === "{") {
      const open = opening();
      if (classBody === -1 && atTop())
        classBody = 1;
      stack.push(open);
    } else if (")]}".includes(char)) {
      if (char === "}" && pendingReturn && stack.length === pendingReturn.depth)
        closeReturn();
      const closed = stack.pop();
      if (char === ")")
        parenOwner = closed?.owner;
      out += char;
      i++;
      last = { kind: "punct", text: char };
      newlineSince = false;
      if (char === "}" && classBody === 1 && atTop()) {
        out += ";";
        classBody = undefined;
      }
      continue;
    }
    out += char;
    i++;
    last = char === ">" && code[i - 2] === "=" ? { kind: "punct", text: "=>" } : { kind: "punct", text: char };
    newlineSince = false;
  }
  closeReturn();
  return returned ? `var __cellValue = undefined; __cell: {
${out}
}
__cellValue` : out;
}
