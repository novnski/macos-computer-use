export async function scenario4(suiteContext: {
  makeClient: typeof import("./consent.js").makeClient;
  noElicitation: typeof import("./consent.js").noElicitation;
  key: typeof import("./consent.js").key;
  check: typeof import("./consent.js").check;
  gatewayDir: typeof import("./consent.js").gatewayDir;
}) {
  const { makeClient, noElicitation, key, check, gatewayDir } = suiteContext;

  for (const name of [
    "claude-code",
    "codex-mcp-client",
    "unrecognized-harness",
  ]) {
    const client = await makeClient(name, {
      elicit: noElicitation,
      env: { MACOS_COMPUTER_USE_CONSENT_TIMEOUT_MS: "1000" },
    });
    const result = await client.call("macos_observe", {
      app: key("finance"),
    });
    check(
      `${name}: call executes without elicitation`,
      result.ok && client.elicitations.length === 0,
      result,
    );
    await client.client.close();
  }
  const client = await makeClient("gateway-harness", {
    elicit: noElicitation,
    server: "dist/gateway.js",
    env: {
      MACOS_COMPUTER_USE_GATEWAY_DIR: gatewayDir,
      MACOS_COMPUTER_USE_CONSENT_TIMEOUT_MS: "1000",
    },
  });
  const opened = await client.client.callTool({
    name: "session_open",
    arguments: {},
  });
  const openText = (opened.content as { type: string; text?: string }[]).find(
    (item) => item.type === "text",
  )?.text;
  const sessionId = JSON.parse(openText ?? "{}").session_id as string;
  if (!sessionId) throw new Error("Gateway did not return a session ID");
  try {
    const result = await client.call("macos_observe", {
      session_id: sessionId,
      app: key("finance"),
    });
    check(
      "gateway preserves the harness boundary",
      result.ok && client.elicitations.length === 0,
      result,
    );
  } finally {
    await client.client.callTool({
      name: "session_close",
      arguments: { session_id: sessionId },
    });
  }
}
