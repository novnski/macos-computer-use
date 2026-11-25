import type { Client } from "@modelcontextprotocol/client";
import type { CallResult } from "./structured-actions.js";
export async function scenario20(suiteContext: {
  b: {
    client: Client;
    call: (
      tool: string,
      args?: Record<string, unknown>,
      signal?: AbortSignal,
    ) => Promise<CallResult>;
    name: string;
  };
  scripted: typeof import("./structured-actions.js").scripted;
  check: typeof import("./structured-actions.js").check;
  noHelpers: typeof import("./structured-actions.js").noHelpers;
  scriptValue: typeof import("./structured-actions.js").scriptValue;
  records: typeof import("./structured-actions.js").records;
  helperProcesses: typeof import("./structured-actions.js").helperProcesses;
  sleep: typeof import("./structured-actions.js").sleep;
}) {
  const {
    b,
    scripted,
    check,
    noHelpers,
    scriptValue,
    records,
    helperProcesses,
    sleep,
  } = suiteContext;

  const compile = await b.call("macos_script", {
    app: scripted.id,
    script: "return (",
  });
  check(
    "compile errors fail script_compile_error",
    compile.error?.code === "script_compile_error" &&
      compile.error?.details?.outcome === "none",
    compile.error,
  );
  const thrown = await b.call("macos_script", {
    app: scripted.id,
    script: 'error "boom" number 42',
  });
  check(
    "runtime errors fail script_error with their number",
    thrown.error?.code === "script_error" &&
      thrown.error?.details?.number === 42,
    thrown.error,
  );
  const big = await b.call("macos_script", {
    app: scripted.id,
    script:
      'set s to ""\nrepeat 3000 times\n  set s to s & "abcdefghij"\nend repeat\nreturn s',
    maxOutputBytes: 4096,
  });
  const bigResult = big.data.result as { text?: string; truncated?: boolean };
  check(
    "output is bounded by maxOutputBytes",
    big.ok &&
      bigResult?.truncated === true &&
      Buffer.byteLength(String(bigResult.text)) <= 4096,
    big.ok
      ? {
          truncated: bigResult?.truncated,
          length: String(bigResult?.text).length,
        }
      : big.error,
  );
  const started = Date.now();
  const slow = await b.call("macos_script", {
    app: scripted.id,
    script: "delay 30\nreturn 1",
    timeoutMs: 1500,
  });
  check(
    "a script past its timeout fails script_timeout, outcome none (no event reached the app)",
    slow.error?.code === "script_timeout" &&
      slow.error?.details?.outcome === "none" &&
      Date.now() - started < 9000,
    { error: slow.error, ms: Date.now() - started },
  );
  check("the timed-out helper is gone", await noHelpers());
  // The helper's timer and its script can reply at the same moment; the loser used to exit before
  // the winner's reply was written (round 3, b54a5de1: script_runner_failed). A script that ends
  // right at its timeout gets either answer, never a missing reply.
  const racing: unknown[] = [];
  for (let attempt = 0; attempt < 6; attempt++) {
    const result = await b.call("macos_script", {
      app: scripted.id,
      script: "delay 1\nreturn 1",
      timeoutMs: 1000,
    });
    // The worker's own answer for a missing reply carries details.source "worker_fallback":
    // the helper itself must have replied every time.
    racing.push(
      result.ok
        ? scriptValue(result)
        : result.error?.details?.source === "worker_fallback"
          ? "missing_reply"
          : result.error?.code,
    );
  }
  records.timeoutRace = racing;
  check(
    "a script ending at its timeout answers its value or the helper's script_timeout, never a missing reply",
    racing.every((value) => value === 1 || value === "script_timeout"),
    racing,
  );
  const walk = await b.call("macos_script", {
    app: scripted.id,
    script: "-- every file of entire contents of home\ndelay 30\nreturn 1",
    timeoutMs: 1500,
  });
  check(
    "a timed-out script that walks entire contents suggests a bounded request",
    walk.error?.code === "script_timeout" &&
      String(walk.error?.message).includes("bounded set of items"),
    walk.error,
  );
  const recovered = await b.call("macos_script", {
    app: scripted.id,
    script: "return 5",
  });
  check(
    "the next script after timeouts runs",
    recovered.ok && scriptValue(recovered) === 5,
    recovered.ok ? recovered.data.result : recovered.error,
  );
  const controller = new AbortController();
  const pending = b
    .call(
      "macos_script",
      { app: scripted.id, script: "delay 30\nreturn 1", timeoutMs: 60000 },
      controller.signal,
    )
    .then(
      (result) => ({ result }),
      (error: unknown) => ({ error: String(error) }),
    );
  const deadline = Date.now() + 8000;
  while (helperProcesses().length === 0 && Date.now() < deadline)
    await sleep(50);
  const running = helperProcesses();
  controller.abort();
  await pending;
  check(
    "cancellation stops the helper",
    running.length === 1 && (await noHelpers(5000)),
    { running },
  );
  const after = await b.call("macos_script", {
    app: scripted.id,
    script: "return 7",
  });
  check(
    "the session runs again after a cancel",
    scriptValue(after) === 7,
    after.data.result ?? after.error,
  );
}
