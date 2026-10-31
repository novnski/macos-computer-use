import { readFile } from "node:fs/promises";
import type { Client } from "@modelcontextprotocol/client";
export type Json = any;
export type Result = {
  ok: boolean;
  data: Record<string, Json>;
  error?: { code: string; message: string; details?: Record<string, Json> };
  ms: number;
  text?: string;
};
export type CaseRecord = {
  name: string;
  status: "passed" | "failed" | "blocked" | "skipped";
  ms: number;
  details?: Record<string, unknown>;
  error?: string;
};
export const helperBundle =
  "dev.novnski.macos-computer-use.fixture.waits.helper";
export async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
  options: { signal?: AbortSignal } = {},
): Promise<Result> {
  const started = Date.now();
  const result = await client.callTool(
    { name, arguments: args },
    { timeout: 180000, signal: options.signal },
  );
  const structured = result.structuredContent as
    | { ok: boolean; data?: Record<string, Json>; error?: Result["error"] }
    | undefined;
  const text = (result.content as { type: string; text?: string }[])
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n");
  return {
    ok: structured?.ok ?? !result.isError,
    data: structured?.data ?? {},
    error:
      structured?.error ??
      (result.isError ? { code: "tool_error", message: text } : undefined),
    ms: Date.now() - started,
    text,
  };
}
export type FixtureState = {
  pid: number;
  active: boolean;
  events: { name: string; at: number; [key: string]: unknown }[];
};
export const readState = async (state: string): Promise<FixtureState> =>
  JSON.parse(await readFile(state, "utf8"));
export async function event(state: string, name: string, after: number) {
  const end = Date.now() + 8000;
  while (Date.now() < end) {
    const found = (await readState(state).catch(() => undefined))?.events.find(
      (item) => item.name === name && item.at >= after - 5,
    );
    if (found) return found;
    await Bun.sleep(25);
  }
  throw new Error(`fixture event ${name} not recorded`);
}
export const condition = (value: Record<string, unknown>) => [value];
