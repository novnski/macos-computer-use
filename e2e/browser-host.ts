// Failure inventory: a non-ASCII bearer token with the same JS string length as the token
// reaches timingSafeEqual with a different byte length and crashes the native host. Both HTTP
// status and WebSocket upgrade must reject it and leave the real host alive for valid requests.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const directory = resolve(root, `artifacts/browser-host-${Date.now()}`);
await mkdir(directory, { recursive: true });
const child = spawn("node", [resolve(root, "dist/browser-host.js")], {
  stdio: ["pipe", "pipe", "pipe"],
});
child.stdout.resume();
let stderr = "";
child.stderr.on("data", (chunk) => {
  stderr += chunk;
});
const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
const registry = resolve(
  homedir(),
  "Library/Caches/macos-computer-use/browsers",
  `${child.pid}.json`,
);
const packet = Buffer.from(
  JSON.stringify({
    type: "hello",
    instanceId: `host-e2e-${child.pid}`,
    protocolVersion: 2,
  }),
);
const header = Buffer.alloc(4);
header.writeUInt32LE(packet.length);
child.stdin.write(Buffer.concat([header, packet]));
let outcome = "failed";
const records: unknown[] = [];
try {
  let endpoint: { port: number; token: string } | undefined;
  for (let i = 0; i < 100 && !endpoint; i++) {
    endpoint = await readFile(registry, "utf8")
      .then((text) => JSON.parse(text))
      .catch(() => undefined);
    if (!endpoint) await sleep(25);
  }
  assert.ok(endpoint, `host registered: ${stderr}`);
  const probe = (token: string, upgrade = false) =>
    new Promise<number>((accept, reject) => {
      const req = request(
        {
          hostname: "127.0.0.1",
          port: endpoint.port,
          path: "/status",
          headers: {
            Authorization: `Bearer ${token}`,
            ...(upgrade
              ? {
                  Connection: "Upgrade",
                  Upgrade: "websocket",
                  "Sec-WebSocket-Version": "13",
                  "Sec-WebSocket-Key": "MDEyMzQ1Njc4OWFiY2RlZg==",
                }
              : {}),
          },
        },
        (res) => {
          res.resume();
          accept(res.statusCode ?? 0);
        },
      );
      req.setTimeout(3000, () => req.destroy(new Error("probe timed out")));
      req.on("error", reject);
      req.end();
    });
  assert.equal(await probe(endpoint.token), 200);
  for (const upgrade of [false, true]) {
    const status = await probe("é".repeat(endpoint.token.length), upgrade);
    records.push({ upgrade, status });
    assert.equal(status, upgrade ? 403 : 404);
    assert.equal(
      await probe(endpoint.token),
      200,
      "valid request still works after malformed token",
    );
  }
  outcome = "passed";
} finally {
  child.kill("SIGTERM");
  await exited;
  await writeFile(
    resolve(directory, "result.json"),
    JSON.stringify({ outcome, records, stderr }, null, 2),
  );
  console.log(JSON.stringify({ outcome, artifact: directory }));
}
