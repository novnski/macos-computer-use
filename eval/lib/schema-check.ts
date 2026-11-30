import { offlineNative } from "./offline-native.js";

type Reply = {
  results?: string[][];
  needs?: [string, string][];
  throws?: { pattern: string };
};

// A lone UTF-16 half cannot cross JSON into the driver's strings. Each becomes U+F0000 + (unit -
// 0xD800), and a real character in U+F0000..U+F0800 is sent after U+F0800, so the mapping is one
// to one; the driver counts, compares and quotes them as the JavaScript string they stand for.
const encode = (text: string) =>
  text.replace(/[\ud800-\udfff]|[\u{f0000}-\u{f0800}]/gu, (c) => {
    const point = c.codePointAt(0) ?? 0;
    return point < 0xe000
      ? String.fromCodePoint(0xf0000 + point - 0xd800)
      : `\u{f0800}${c}`;
  });
const decode = (text: string) =>
  text.replace(
    /\u{f0800}([\u{f0000}-\u{f0800}])|[\u{f0000}-\u{f07ff}]/gu,
    (c, kept?: string) =>
      kept ?? String.fromCharCode(0xd800 + (c.codePointAt(0) ?? 0) - 0xf0000),
  );
const deep = (value: unknown): unknown =>
  typeof value === "string"
    ? encode(value)
    : Array.isArray(value)
      ? value.map(deep)
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value).map(([key, item]) => [
              encode(key),
              deep(item),
            ]),
          )
        : value;

/** Checks every { schema, value } in `mcu-dev eval-schema-check`, which owns the validation. For a
 * pattern outside its regular-expression subset it asks for `new RegExp(pattern).test(text)`; that
 * inert predicate is answered here, in rounds, and a pattern RegExp refuses is rethrown where the
 * script threw. The shipped catalog's patterns are all native, so it takes one call. */
export function checkSchemas(
  checks: { schema: unknown; value: unknown }[],
): string[][] {
  if (!checks.length) return [];
  const checksJson = JSON.stringify(deep(checks));
  const answers: [string, string, boolean | "throws"][] = [];
  const asked = new Set<string>();
  for (;;) {
    const reply = offlineNative<Reply>("eval-schema-check", {
      encoding: "lone-halves-v1",
      checksJson,
      answersJson: JSON.stringify(answers),
    });
    if (reply.throws) {
      RegExp(decode(reply.throws.pattern));
      throw new Error(`RegExp ${reply.throws.pattern} was reported to throw`);
    }
    if (reply.results) return reply.results.map((errors) => errors.map(decode));
    // Every round answers at least one new question, or the driver made no progress.
    const fresh = (reply.needs ?? []).filter(
      ([pattern, text]) => !asked.has(JSON.stringify([pattern, text])),
    );
    if (!fresh.length) throw new Error("eval-schema-check made no progress");
    for (const [pattern, text] of fresh) {
      asked.add(JSON.stringify([pattern, text]));
      let answer: boolean | "throws";
      try {
        answer = new RegExp(decode(pattern)).test(decode(text));
      } catch {
        answer = "throws";
      }
      answers.push([pattern, text, answer]);
    }
  }
}
