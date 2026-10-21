// Port of src/repl-hoist.ts, transpiled without dependencies. Keep behavior aligned by E2E.
// Private code must keep working after a cell changes its realm's public prototypes.
const uncurry = fn => Function.prototype.call.bind(fn);
const stringSlice = uncurry(String.prototype.slice);
const stringTrim = uncurry(String.prototype.trim);
const stringIncludes = uncurry(String.prototype.includes);
const stringIndexOf = uncurry(String.prototype.indexOf);
const regexpExec = uncurry(RegExp.prototype.exec);
const regexpTest = (pattern, text) => regexpExec(pattern, text) !== null;
const arrayIncludes = uncurry(Array.prototype.includes);
const arraySome = uncurry(Array.prototype.some);
const arrayPush = uncurry(Array.prototype.push);
const arrayPop = uncurry(Array.prototype.pop);
const arrayAt = uncurry(Array.prototype.at);
const setHas = uncurry(Set.prototype.has);
const setPrototypeOf = Object.setPrototypeOf;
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
  const stack = setPrototypeOf([], null);
  let last;
  let newlineSince = false;
  let parenOwner;
  let classBody;
  let pendingReturn;
  let returned = false;
  const atTop = () => stack.length === 0;
  const inFunction = () => arraySome(stack, (open) => open.kind === "body");
  const statementStart = (topOnly) => {
    if (topOnly && !atTop())
      return false;
    if (!last)
      return true;
    if (last.kind === "punct" && arrayIncludes([";", "}", "{"], last.text))
      return true;
    if (last.kind === "punct" && last.text === ")" && setHas(blockOwners, parenOwner ?? ""))
      return true;
    if (last.kind === "word" && setHas(blockWords, last.text))
      return true;
    if (!topOnly && last.kind === "punct" && last.text === ":")
      return true;
    if (!newlineSince)
      return false;
    return !(last.kind === "punct" && setHas(continuing, last.text));
  };
  const regexAllowed = () => !last || last.kind === "punct" && !stringIncludes(")]}", last.text) || last.kind === "word" && setHas(regexAfterWords, last.text);
  const closeReturn = () => {
    if (!pendingReturn)
      return;
    if (stringTrim(stringSlice(out, pendingReturn.start)) === "")
      out += "undefined";
    out += "); break __cell; }";
    pendingReturn = undefined;
  };
  const opening = () => {
    if (last?.kind === "punct" && last.text === "=>")
      return { kind: "body" };
    if (last?.kind === "punct" && last.text === ")")
      return { kind: setHas(blockOwners, parenOwner ?? "") ? "block" : "body" };
    if (last?.kind === "word" && setHas(blockWords, last.text))
      return { kind: "block" };
    if (statementStart(false))
      return { kind: "block" };
    return { kind: "other" };
  };
  while (i < code.length) {
    const char = code[i];
    const next = code[i + 1];
    const inTemplate = arrayAt(stack, -1)?.kind === "`";
    if (inTemplate) {
      if (char === "\\") {
        out += char + (next ?? "");
        i += 2;
        continue;
      }
      if (char === "`") {
        arrayPop(stack);
        out += char;
        i++;
        last = { kind: "value", text: "`" };
        newlineSince = false;
        continue;
      }
      if (char === "$" && next === "{") {
        arrayPush(stack, { kind: "${" });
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
        const rest = regexpExec(/^\s*([\s\S])/, stringSlice(code, i + 1))?.[1] ?? "";
        const open = stringTrim(stringSlice(out, pendingReturn.start)) === "";
        if (open || !(last?.kind === "punct" && setHas(continuing, last.text) || setHas(continuesFromNextLine, rest)))
          closeReturn();
      }
      newlineSince = true;
      out += char;
      i++;
      continue;
    }
    if (regexpTest(/\s/, char)) {
      out += char;
      i++;
      continue;
    }
    if (char === "/" && next === "/") {
      const end = stringIndexOf(code, `
`, i);
      const stop = end === -1 ? code.length : end;
      out += stringSlice(code, i, stop);
      i = stop;
      continue;
    }
    if (char === "/" && next === "*") {
      const end = stringIndexOf(code, "*/", i + 2);
      const stop = end === -1 ? code.length : end + 2;
      const comment = stringSlice(code, i, stop);
      if (stringIncludes(comment, `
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
      out += stringSlice(code, i, j + 1);
      i = j + 1;
      last = { kind: "value", text: char };
      newlineSince = false;
      continue;
    }
    if (char === "`") {
      arrayPush(stack, { kind: "`" });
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
      while (j < code.length && regexpTest(identifierPart, code[j]))
        j++;
      out += stringSlice(code, i, j);
      i = j;
      last = { kind: "value", text: "/" };
      newlineSince = false;
      continue;
    }
    if (regexpTest(identifierStart, char)) {
      let j = i + 1;
      while (j < code.length && regexpTest(identifierPart, code[j]))
        j++;
      const word = stringSlice(code, i, j);
      const after = regexpExec(/^\s*([\s\S])/, stringSlice(code, j))?.[1] ?? "";
      if (statementStart(true)) {
        if (word === "const" || word === "let" && regexpTest(/[A-Za-z_$[{\u0080-￿]/, after)) {
          out += "var";
          i = j;
          last = { kind: "word", text: "var" };
          newlineSince = false;
          continue;
        }
        const name = regexpExec(/^\s+([A-Za-z_$][\w$]*)/, stringSlice(code, j))?.[1];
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
    if (regexpTest(/[0-9]/, char) || char === "." && regexpTest(/[0-9]/, next ?? "")) {
      let j = i + 1;
      while (j < code.length && regexpTest(/[\w.]/, code[j]))
        j++;
      out += stringSlice(code, i, j);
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
      arrayPush(stack, {
        kind: char,
        owner: char === "(" && last?.kind === "word" ? last.text : undefined
      });
    } else if (char === "{") {
      const open = opening();
      if (classBody === -1 && atTop())
        classBody = 1;
      arrayPush(stack, open);
    } else if (stringIncludes(")]}", char)) {
      if (char === "}" && pendingReturn && stack.length === pendingReturn.depth)
        closeReturn();
      const closed = arrayPop(stack);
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
