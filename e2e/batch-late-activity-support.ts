import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Client } from "@modelcontextprotocol/client";
import { eventually, type FixtureState, type Json } from "./batch-support.js";

const metaKey = "dev.novnski.macos-computer-use/trace";
export const mark = () => ({
  traceId: randomUUID(),
  spanId: randomUUID(),
  runId: "late-activity-e2e",
});
export const meta = (trace: ReturnType<typeof mark>) => ({
  [metaKey]: { version: 1, trace },
});
export type Envelope = { ok: boolean; data?: Json; error?: Json };
export function envelope(
  reply: Awaited<ReturnType<Client["callTool"]>>,
): Envelope {
  const text = reply.content.find((item) => item.type === "text")?.text;
  return (reply.structuredContent ??
    JSON.parse(String(text ?? "null"))) as Envelope;
}
export function rawData(reply: Awaited<ReturnType<Client["callTool"]>>): Json {
  if (reply.isError === true) throw new Error("Raw worker returned an error");
  const text = reply.content.find((item) => item.type === "text")?.text;
  return JSON.parse(String(text ?? "null"));
}
export async function rows(path: string): Promise<Json[]> {
  const text = await readFile(path, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}
export const count = (state: FixtureState, name: string) =>
  state.events.filter((event) => event.name === name).length;
export const safeRow = (row: Json) => ({
  id: row.id,
  session: row.session,
  client: row.client,
  operation: row.operation,
  summary: row.summary,
  state: row.state,
  delivery: row.delivery,
  outcome: row.outcome,
});

export async function verifyTraces(
  files: string[],
  expected: string[][],
  secret: string,
) {
  const all = async () => (await Promise.all(files.map(rows))).flat();
  const events = await eventually(
    all,
    (items) =>
      expected.every(([id, operation, outcome]) =>
        items.some(
          (event) =>
            event.event === "span_end" &&
            event.traceId === id &&
            event.fields?.operation === operation &&
            event.fields?.outcome === outcome,
        ),
      ),
    "correlated unknown and success spans",
    10_000,
  );
  const text = (
    await Promise.all(
      files.map((path) => readFile(path, "utf8").catch(() => "")),
    )
  ).join("\n");
  if (text.includes(secret) || text.includes("Late Activity public"))
    throw new Error("Telemetry contains protected activity content");
  return expected.map(([traceId, operation, outcome]) => ({
    traceId,
    operation,
    outcome,
    present: events.some(
      (event) =>
        event.event === "span_end" &&
        event.traceId === traceId &&
        event.fields?.operation === operation &&
        event.fields?.outcome === outcome,
    ),
  }));
}
