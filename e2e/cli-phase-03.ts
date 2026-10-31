import { rm } from "node:fs/promises";
import { createServer } from "node:net";
import { productRuntime } from "../scripts/product-entrypoints.js";
import {
  type CliDisconnectContext,
  verifyRustCliDisconnect,
} from "./cli-rust-disconnect.js";
import { socketPath } from "./socket-dir.js";
export async function phase3(
  suiteContext: CliDisconnectContext & {
    fakeActs: typeof import("./cli.js").fakeActs;
    mcu: typeof import("./cli.js").mcu;
    check: typeof import("./cli.js").check;
    code: typeof import("./cli.js").code;
  },
) {
  if (productRuntime() === "rust") return verifyRustCliDisconnect(suiteContext);
  const { mcu, check, code } = suiteContext;

  // ------------------------------------------------------------- lost answer: exit 3, no retry
  const fakeSocket = socketPath("cli-fake.sock");
  await rm(fakeSocket, { force: true });
  const fake = createServer((connection) => {
    let buffer = "";
    connection.on("data", (chunk) => {
      buffer += chunk.toString();
      for (;;) {
        const end = buffer.indexOf("\n");
        if (end < 0) return;
        const request = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (request.method === "act") {
          suiteContext.fakeActs++;
          connection.destroy();
          return;
        }
        const result =
          request.method === "observe"
            ? {
                observationId: "00000000-0000-4000-8000-000000000000",
                app: { name: "Fake" },
                truncated: false,
                windows: [],
                elements: [
                  {
                    elementId: "1",
                    role: "AXButton",
                    title: "Send",
                    value: "",
                    description: "",
                    actions: ["AXPress"],
                    depth: 1,
                  },
                ],
              }
            : {
                accessibility: true,
                screenRecording: true,
                pid: 1,
                buildId: "fake",
              };
        connection.write(
          `${JSON.stringify({ id: request.id, ok: true, result })}\n`,
        );
      }
    });
  });
  await new Promise<void>((done) => fake.listen(fakeSocket, done));
  const lost = await mcu(["click", "Fake", "--title", "Send"], {
    env: { MACOS_COMPUTER_USE_SOCKET_PATH: fakeSocket },
  });
  fake.close();
  await rm(fakeSocket, { force: true });
  check(
    "an action whose answer is lost exits 3 (outcome_unknown) and is sent exactly once",
    lost.exit === 3 &&
      code(lost) === "outcome_unknown" &&
      suiteContext.fakeActs === 1,
    { exit: lost.exit, error: lost.json.error, acts: suiteContext.fakeActs },
  );
}
