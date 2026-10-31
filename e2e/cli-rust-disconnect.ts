// The CLI's retained no-replay contract against a real app, real typed engine and real fixture.
import { chmod, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { launchInBackground } from "./focus-guard.js";
import { dropMutationReply } from "./rust-distribution-disconnect.js";
import { socketPath } from "./socket-dir.js";

export type CliDisconnectContext = {
  root: string;
  fixtureBundle: string;
  statePath: string;
  socket: string;
  accessible: boolean;
  blocked: { check: string; reason: string }[];
  fixtureState: typeof import("./cli.js").fixtureState;
  eventually: typeof import("./cli.js").eventually;
  mcu: typeof import("./cli.js").mcu;
  check: typeof import("./cli.js").check;
  code: typeof import("./cli.js").code;
};
export async function verifyRustCliDisconnect(h: CliDisconnectContext) {
  if (!h.accessible) {
    h.blocked.push({
      check: "CLI no replay after a lost mutation reply",
      reason:
        "Accessibility is unavailable; the genuine native mutation cannot be exercised",
    });
    return;
  }
  await rm(h.statePath, { force: true });
  const fixture = await launchInBackground(
    resolve(h.fixtureBundle, ".."),
    [h.statePath],
    async () => {
      const state = await h.fixtureState();
      return typeof state.pid === "number" ? state.pid : undefined;
    },
  );
  const ready = await h.eventually(
    () => h.mcu(["observe", String(fixture.pid)]),
    (value) => {
      const data = value.json.data as
        | { elements?: { title?: string }[] }
        | undefined;
      return (
        value.exit === 0 &&
        data?.elements?.some((item) => item.title === "Increment") === true
      );
    },
    10000,
  );
  h.check(
    "the genuine lost-reply fixture is observable before the mutation",
    ready.exit === 0,
  );
  const control = socketPath("cli-loss.sock");
  const proxySocket = `${control}.engine`;
  const proxy = await dropMutationReply(proxySocket, `${h.socket}.engine`);
  await chmod(proxySocket, 0o600);
  try {
    const state = await h.fixtureState();
    const before = Number(state.clicks ?? 0);
    const lost = await h.mcu(
      [
        "click",
        String(fixture.pid),
        "--role",
        "button",
        "--title",
        "Increment",
        "--no-launch",
      ],
      {
        env: {
          MACOS_COMPUTER_USE_SOCKET_PATH: control,
          MACOS_COMPUTER_USE_ENGINE_SOCKET: proxySocket,
        },
      },
    );
    const after = await h.eventually(
      h.fixtureState,
      (value) => Number(value.clicks) === before + 1,
    );
    h.check(
      "an action whose answer is lost exits 3 (outcome_unknown) and is sent exactly once",
      lost.exit === 3 &&
        h.code(lost) === "outcome_unknown" &&
        proxy.receipt.mutationRequests === 1 &&
        proxy.receipt.droppedReplies === 1 &&
        Number(after.clicks) === before + 1,
      {
        exit: lost.exit,
        error: lost.json.error,
        before,
        after: after.clicks,
        receipt: proxy.receipt,
      },
    );
  } finally {
    await proxy.close();
    await rm(proxySocket, { force: true });
    fixture.kill();
  }
}
