// An action's includeScreenshot image (docs/features/tool-loop.md, section 15).
type Result = {
  isError?: boolean;
  content: { type: "text"; text: string }[];
  structuredContent: unknown;
};

/**
 * Moves an action result's includeScreenshot PNG into MCP image content; the JSON keeps its
 * metadata and content index. Other results pass through unchanged.
 */
export async function withActionImage(pending: Promise<Result>) {
  const result = await pending;
  const output = result.structuredContent as {
    ok: boolean;
    data?: Record<string, unknown>;
  };
  const shot = output.data?.screenshot as Record<string, unknown> | undefined;
  if (!output.ok || !shot || typeof shot.data !== "string") return result;
  const { data: bytes, ...metadata } = shot;
  const data = {
    ...output.data,
    screenshot: { ...metadata, contentIndex: 1 },
  };
  const stripped = { ok: true, data };
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(stripped) },
      {
        type: "image" as const,
        data: bytes as string,
        mimeType: String(metadata.mimeType ?? "image/png"),
      },
    ],
    structuredContent: stripped,
  };
}
