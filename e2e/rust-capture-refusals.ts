import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/client";

type ToolReply = Awaited<ReturnType<Client["callTool"]>>;

export const windowNotFound =
  /no on-screen CoreGraphics window matched|window.*not.*found|window_not_found/i;

export function captureRefusal(failures: string[]) {
  return (result: ToolReply, code: RegExp) => {
    const text =
      result.content.find((item) => item.type === "text")?.text ?? "";
    // Keep unexpected refusals in result.json even when the following assertion fails.
    failures.push(text);
    assert.equal(result.isError, true, text);
    assert.match(text, code);
    assert.equal(
      result.content.some((item) => item.type === "image"),
      false,
      "refusals never return pixels",
    );
  };
}
