import type { Json } from "./capture-privacy.js";
export async function scenario5(suiteContext: {
  call: typeof import("./capture-privacy.js").call;
  roles: typeof import("./capture-privacy.js").roles;
  check: typeof import("./capture-privacy.js").check;
  records: typeof import("./capture-privacy.js").records;
}) {
  const { call, roles, check, records } = suiteContext;

  const read = await call("macos_read_text", { app: roles.granted.id });
  check("OCR succeeds", read.ok, read.error);
  const ocr = read.data.ocr;
  const text = (ocr?.lines ?? []).map((line: Json) => line.text).join("\n");
  records.ocr = { text, redactions: ocr?.redactions };
  check("ocr.redactions is 1", ocr?.redactions === 1, ocr?.redactions);
  check("no OCR line contains the secret", !/hunter2|secret/i.test(text), text);
  check("the plain field is still read", /visible|4417/i.test(text), text);
}
