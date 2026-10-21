// Scan every submitted text and its sizable control-delimited segments without echoing them.
const strings = (value: unknown): string[] => {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value && typeof value === "object")
    return Object.values(value as Record<string, unknown>).flatMap(strings);
  return [];
};

export function assertNoTextLeaks(
  traceText: string,
  serverStderr: string,
  hostStderr: string,
  publicText: string,
  submitted: string[],
  extras: string[],
) {
  if (submitted.length === 0) throw new Error("no submitted text was tracked");
  const traceValues = traceText
    .trim()
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => strings(JSON.parse(line) as unknown));
  const publicValues = strings(JSON.parse(publicText) as unknown);
  const candidates = new Set([...submitted, ...extras]);
  for (const text of submitted)
    for (const part of text.split(/[\t\r\n]+/))
      if (part.length >= 5) candidates.add(part);
  for (const value of candidates) {
    if (!value) continue;
    const long = value.length >= 5;
    if (
      traceValues
        .concat(publicValues)
        .some((item) => (long ? item.includes(value) : item === value)) ||
      (long && (serverStderr.includes(value) || hostStderr.includes(value)))
    )
      throw new Error("submitted text leaked to diagnostics or public verdict");
  }
  return submitted.length;
}
