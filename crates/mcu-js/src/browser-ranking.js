// Deterministic scoring retained from the browser snapshot contract.
function makeBrowserRanking(){
const clip = (value, size = 120) => value.replace(/\s+/g, " ").trim().slice(0, size);
function fail(code, message) {
  throw new Error(`${code}: ${message}`);
}
const stopwords = new Set([
  "the",
  "a",
  "an",
  "to",
  "for",
  "on",
  "in",
  "of",
  "with",
  "and",
  "my",
  "this",
  "that",
  "please",
  "click",
  "press",
  "tap",
  "find",
  "element",
  "called",
  "named",
  "labeled",
  "labelled",
  "titled",
  "says",
  "say",
  "which",
  "is",
  "at"
]);
const roleText = {
  button: "button btn",
  PopUpButton: "button dropdown menu popup select",
  ToggleButton: "button toggle",
  DisclosureTriangle: "button disclosure expand toggle",
  link: "link anchor",
  textbox: "textbox text box field input",
  searchbox: "searchbox search box field input",
  combobox: "combobox combo box dropdown select picker field input",
  listbox: "listbox list box select",
  option: "option item choice",
  checkbox: "checkbox check box tick",
  radio: "radio button option choice",
  switch: "switch toggle",
  slider: "slider range",
  spinbutton: "spinbutton number field input stepper",
  tab: "tab",
  menuitem: "menu item menuitem option",
  menuitemcheckbox: "menu item checkbox",
  menuitemradio: "menu item radio",
  treeitem: "tree item",
  editable: "editor editable text box field input",
  ColorWell: "color picker field input",
  Date: "date picker field input",
  DateTime: "date time picker field input",
  InputTime: "time picker field input",
  scrollbar: "scrollbar"
};
const synonyms = {
  cart: ["basket", "bag", "trolley"],
  basket: ["cart", "bag"],
  bag: ["cart", "basket"],
  search: ["find", "query", "lookup"],
  find: ["search"],
  login: ["signin", "sign", "log"],
  signin: ["login", "log", "sign"],
  logout: ["signout", "sign", "log"],
  signup: ["register", "join", "create"],
  register: ["signup", "join"],
  submit: ["send", "save", "go", "confirm"],
  send: ["submit"],
  save: ["submit", "store"],
  close: ["dismiss", "cancel", "x"],
  dismiss: ["close"],
  next: ["continue", "forward"],
  continue: ["next", "proceed"],
  back: ["previous", "prev", "return"],
  previous: ["back", "prev"],
  email: ["mail", "e-mail"],
  mail: ["email"],
  password: ["passcode", "passphrase", "pass"],
  delete: ["remove", "trash"],
  remove: ["delete"],
  menu: ["navigation", "hamburger"],
  phone: ["telephone", "mobile", "tel"],
  quantity: ["qty", "amount"],
  qty: ["quantity"],
  buy: ["purchase", "checkout", "order"],
  checkout: ["buy", "pay", "purchase"],
  name: ["fullname"],
  message: ["comment", "note"],
  comment: ["message", "reply"]
};
const tokenize = (value) => value.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const stem = (token) => token.length > 4 ? token.replace(/(ings|ing|ers|er|es|ed|s)$/, "") : token.length > 3 ? token.replace(/s$/, "") : token;
function tokenMatch(token, fieldTokens) {
  let best = 0;
  const tokenStem = stem(token);
  for (const field of fieldTokens) {
    if (field === token)
      return 1;
    if (stem(field) === tokenStem)
      best = Math.max(best, 0.9);
    else if (token.length >= 3 && field.length >= 3 && (field.startsWith(token) || token.startsWith(field)))
      best = Math.max(best, 0.75);
    else if (synonyms[token]?.includes(field))
      best = Math.max(best, 0.7);
  }
  return best;
}
function rankElements(elements, query, limit = 20) {
  if (typeof query !== "string" || !query.trim() || query.length > 200)
    fail("invalid_query", "find(query) needs a description of 1 to 200 characters, such as 'search box' or 'add to cart button'.");
  if (!Number.isInteger(limit) || limit < 1 || limit > 20)
    throw new TypeError("limit must be an integer from 1 to 20");
  const words = tokenize(query).filter((word) => !stopwords.has(word));
  if (!words.length)
    fail("invalid_query", `${JSON.stringify(query)} has no descriptive words; name the control, its label or nearby text.`);
  const scored = [];
  for (const element of elements) {
    const fields = [
      ["name", element.name, 1],
      ["placeholder", element.placeholder ?? "", 0.9],
      ["role", `${element.role} ${roleText[element.role] ?? ""}`, 0.8],
      ["description", element.description ?? "", 0.6],
      ["value", element.secure ? "" : element.value ?? "", 0.5],
      ["nearby", element.nearby, 0.4],
      ["heading", element.heading, 0.3],
      [
        "link",
        element.url ? element.url.replace(/^[a-z]+:\/\/[^/]+/i, "") : "",
        0.3
      ]
    ];
    const tokenized = fields.map(([field, text, weight]) => [field, text, weight, tokenize(text)]);
    let total = 0;
    const hits = new Map;
    for (const word of words) {
      let best = 0;
      let where = "";
      for (const [field, , weight, tokens] of tokenized) {
        const value = tokenMatch(word, tokens) * weight;
        if (value > best) {
          best = value;
          where = field;
        }
      }
      if (best > 0) {
        total += best;
        hits.set(where, [...hits.get(where) ?? [], word]);
      }
    }
    const coverage = total / words.length;
    let score = coverage * 70;
    const reasons = [];
    const covered = (text) => {
      const core = tokenize(text).filter((word) => !stopwords.has(word));
      return core.length > 0 && core.length <= 8 && core.every((token) => words.some((word) => tokenMatch(word, [token]) >= 0.9));
    };
    if (covered(element.name)) {
      score += 20;
      reasons.push(`whole name ${JSON.stringify(element.name)} matched`);
    } else if (element.placeholder && covered(element.placeholder)) {
      score += 12;
      reasons.push(`whole placeholder ${JSON.stringify(element.placeholder)} matched`);
    }
    const missing = words.filter((word) => ![...hits.values()].some((list) => list.includes(word)));
    if (coverage < 0.5 && !reasons.length)
      continue;
    for (const [field, list] of hits) {
      const text = field === "role" ? element.role : field === "nearby" ? element.nearby : field === "heading" ? element.heading : field === "link" ? element.url ?? "" : fields.find(([name]) => name === field)?.[1] ?? "";
      reasons.push(`${field} ${JSON.stringify(clip(text, 60))} matches ${list.join(", ")}`);
    }
    if (missing.length)
      reasons.push(`no match for ${missing.join(", ")}`);
    if (element.states.includes("disabled")) {
      score -= 5;
      reasons.push("disabled");
    }
    scored.push({
      ref: element.ref,
      role: element.role,
      name: element.name,
      score: Math.round(score * 10) / 10,
      reasons,
      ...element.value !== undefined ? { value: element.value } : {},
      ...element.placeholder ? { placeholder: element.placeholder } : {},
      ...element.nearby ? { nearby: element.nearby } : {}
    });
  }
  scored.sort((a, b) => b.score - a.score || a.ref.localeCompare(b.ref, "en", { numeric: true }));
  if (!scored.length)
    return {
      query,
      total: 0,
      matches: [],
      hint: "Nothing matched. Use words from the control's label, placeholder or nearby text, or call tab.snapshot()."
    };
  const top = scored[0].score;
  const tier = scored.filter((match) => match.score >= top - 0.5);
  if (tier.length > limit) {
    const examples = [
      ...new Set(tier.map((match) => match.nearby).filter(Boolean))
    ].slice(0, 3).map((text) => JSON.stringify(clip(String(text), 40)));
    fail("find_ambiguous", `${tier.length} elements match ${JSON.stringify(query)} equally well (limit ${limit}). Add distinguishing words${examples.length ? `, for example nearby text such as ${examples.join(", ")}` : ""}, or use tab.snapshot().`);
  }
  return { query, total: scored.length, matches: scored.slice(0, limit) };
}

return rankElements;
}
