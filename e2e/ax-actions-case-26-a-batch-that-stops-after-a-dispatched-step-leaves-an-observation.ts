import assert from "node:assert/strict";
import { productLaunch } from "../scripts/product-entrypoints.js";
import type { Reply } from "./ax-actions.js";
export async function scenario26(suiteContext: {
  observe: typeof import("./ax-actions.js").observe;
  find: typeof import("./ax-actions.js").find;
  call: typeof import("./ax-actions.js").call;
  callOn: typeof import("./ax-actions.js").callOn;
  connectSession: typeof import("./ax-actions.js").connectSession;
  app: typeof import("./ax-actions.js").app;
  root: typeof import("./ax-actions.js").root;
  socket: typeof import("./ax-actions.js").socket;
  workerApp: typeof import("./ax-actions.js").workerApp;
  state: typeof import("./ax-actions.js").state;
  ranAfter: (
    count: number,
    name: string,
  ) => Promise<{ name: string; active: boolean; keyWindow: boolean }[]>;
}) {
  const {
    observe,
    find,
    call,
    callOn,
    connectSession,
    app,
    root,
    socket,
    workerApp,
    state,
    ranAfter,
  } = suiteContext;
  const peer = await connectSession("ax-actions-freshness-peer");
  const menu = {
    action: "invoke",
    app: app(),
    path: ["Actions", "Delegate Command"],
  };
  const blocked = async (
    label: string,
    run: () => Promise<Reply>,
    code = "observation_required",
  ) => {
    const before = (await state()).invocations.length;
    const reply = await run();
    await Bun.sleep(300);
    const after = (await state()).invocations.length;
    assert.equal(reply.ok, false, `${label}: unexpectedly dispatched`);
    assert.equal(reply.error?.code, code, JSON.stringify(reply));
    assert.equal(
      after,
      before,
      `${label}: refused menu must not reach fixture`,
    );
    return { label, error: reply.error, before, after };
  };
  try {
    // Both sessions see this app before the batch. A later look by one must not clear the other.
    const beforePeer = await callOn(peer, "macos_observe", {
      app: app(),
      format: "json",
    });
    assert.equal(beforePeer.ok, true, JSON.stringify(beforePeer.error));
    const o = await observe();
    const field = find(o, (item) => item.role === "AXTextField", "field");
    // The first step is dispatched, then its expectation is unmet: the batch stops there.
    const raw = await call("macos_batch", {
      app: app(),
      observationId: o.observationId,
      steps: [
        {
          type: "click",
          elementId: field.elementId,
          expect: { window: { title: "No Such Window" }, timeoutMs: 0 },
        },
        { type: "click", elementId: field.elementId },
      ],
    });
    const text = (raw.data?.content as { text?: string }[] | undefined)?.[0]
      ?.text;
    const reply = (text ? JSON.parse(text) : raw) as Reply;
    const batch = reply.data as {
      status?: string;
      requiresObservation?: boolean;
      steps?: { status: string }[];
    };
    assert.equal(reply.ok, false, JSON.stringify(reply));
    assert.equal(batch.steps?.[0]?.status, "dispatched", JSON.stringify(batch));
    assert.equal(batch.requiresObservation, true, JSON.stringify(batch));
    const first = await blocked("owner before look", () =>
      call("macos_menu", menu),
    );
    const second = await blocked("peer before look", () =>
      callOn(peer, "macos_menu", menu),
    );

    // A genuinely new CLI process enrolls after the mutation. Its initial exact menu command
    // remains allowed without transferring or fabricating a look from either existing session.
    const beforeCli = (await state()).invocations.length;
    const cli = productLaunch(root, "cli", {
      ...process.env,
      MACOS_COMPUTER_USE_APP_PATH: workerApp,
      MACOS_COMPUTER_USE_SOCKET_PATH: socket,
    });
    const child = Bun.spawn(
      [
        cli.command,
        ...cli.args,
        "menu",
        app(),
        "Actions > Delegate Command",
        "--json",
        "--no-launch",
      ],
      {
        cwd: root,
        env: cli.env,
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(20_000),
      },
    );
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    assert.equal(exit, 0, "fresh CLI failed: " + stderr + " " + stdout);
    const cliReply = JSON.parse(stdout) as {
      ok?: boolean;
      data?: { dispatched?: boolean };
    };
    assert.equal(cliReply.ok, true, stdout);
    assert.equal(cliReply.data?.dispatched, true, stdout);
    const cliEffect = await ranAfter(beforeCli, "delegate");
    assert.deepEqual(
      cliEffect.map((item) => item.name),
      ["delegate"],
    );
    const ownerAfterCli = await blocked("owner after fresh CLI", () =>
      call("macos_menu", menu),
    );
    const peerAfterCli = await blocked("peer after fresh CLI", () =>
      callOn(peer, "macos_menu", menu),
    );
    const peerLook = await callOn(peer, "macos_observe", {
      app: app(),
      format: "json",
    });
    assert.equal(peerLook.ok, true, JSON.stringify(peerLook.error));
    const stillBlocked = await blocked("owner after peer look", () =>
      call("macos_menu", menu),
    );
    const beforePeerAction = (await state()).invocations.length;
    const peerAction = await callOn(peer, "macos_menu", menu);
    assert.equal(peerAction.ok, true, JSON.stringify(peerAction.error));
    const peerEffect = await ranAfter(beforePeerAction, "delegate");
    assert.deepEqual(
      peerEffect.map((item) => item.name),
      ["delegate"],
    );
    const ownerStillBlocked = await blocked("owner after peer action", () =>
      call("macos_menu", menu),
    );
    const ownerLook = await observe();
    const foreign = await blocked(
      "peer uses owner's live observation",
      () =>
        callOn(peer, "macos_menu", {
          action: "invoke",
          observationId: ownerLook.observationId,
          path: ["Actions", "Delegate Command"],
        }),
      "stale_observation",
    );
    const beforeOwnerAction = (await state()).invocations.length;
    const ownerAction = await call("macos_menu", menu);
    assert.equal(ownerAction.ok, true, JSON.stringify(ownerAction.error));
    const ownerEffect = await ranAfter(beforeOwnerAction, "delegate");
    assert.deepEqual(
      ownerEffect.map((item) => item.name),
      ["delegate"],
    );
    return {
      batch: batch.status,
      first,
      second,
      cliReply,
      cliEffect,
      ownerAfterCli,
      peerAfterCli,
      stillBlocked,
      ownerStillBlocked,
      foreign,
      peerEffect,
      ownerEffect,
    };
  } finally {
    await peer.close();
  }
}
