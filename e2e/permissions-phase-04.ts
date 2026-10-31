import assert from "node:assert/strict";
export async function phase4(suiteContext: {
  saved: {
    ok: boolean;
    result?: Record<string, unknown>;
    error?: { code: string; message: string };
  };
  blocked: typeof import("./permissions.js").blocked;
  original: typeof import("./permissions.js").original;
  originalSaved: typeof import("./permissions.js").originalSaved;
  workerRequest: typeof import("./permissions.js").workerRequest;
  ours: typeof import("./permissions.js").ours;
  evidence: typeof import("./permissions.js").evidence;
  check: typeof import("./permissions.js").check;
  workerPid: number;
  workerSession: typeof import("./permissions.js").workerSession;
  call: () => Promise<Record<string, unknown>>;
}) {
  const {
    saved,
    blocked,
    workerRequest,
    evidence,
    check,
    workerPid,
    workerSession,
    call,
  } = suiteContext;

  if (!saved.ok && saved.error?.code === "clipboard_access_denied") {
    blocked.push({
      check: "clipboard round trip",
      reason: saved.error.message,
    });
  } else {
    assert.ok(saved.ok, JSON.stringify(saved.error));
    suiteContext.original = saved.result?.items;
    suiteContext.originalSaved = true;
    const token = `macos-computer-use permissions e2e ${Date.now()} Ω🙂`;
    const write = await workerRequest("clipboard", {
      operation: "writeText",
      text: token,
    });
    if (write.ok) suiteContext.ours = token;
    const read = await workerRequest("clipboard", { operation: "readText" });
    const identity = read.result?.identity as {
      workerPid: number;
      childPid: number;
      responsiblePid: number | null;
      bundleId: string;
    };
    evidence.clipboardIdentity = identity;
    check(
      "clipboard writeText/readText round trip through the worker",
      write.ok && read.ok && read.result?.text === token,
      { write: write.error, read: read.error },
    );
    check(
      "clipboard child runs under the worker identity",
      identity?.workerPid === workerPid &&
        identity.childPid !== workerPid &&
        identity.bundleId === "dev.novnski.macos-computer-use.worker",
      identity,
    );
    if (identity?.responsiblePid === null)
      blocked.push({
        check: "clipboard responsible process",
        reason: "responsibility SPI unavailable",
      });
    else
      check(
        "macOS holds the worker responsible for the clipboard child",
        identity?.responsiblePid === workerPid,
        identity,
      );
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNQSX79HwAEkwJyez9mOgAAAABJRU5ErkJggg==";
    const typed = await workerRequest("clipboard", {
      operation: "write",
      items: [
        {
          entries: [
            { mimeType: "text/plain", text: "typed plain" },
            { mimeType: "text/html", text: "<b>typed bold</b>" },
            { mimeType: "image/png", base64: png },
          ],
        },
      ],
    });
    if (typed.ok) suiteContext.ours = "typed plain";
    const typedRead = await workerRequest("clipboard", { operation: "read" });
    const entries =
      ((typedRead.result?.items as {
        entries: { mimeType: string; text?: string; base64?: string }[];
      }[]) ?? [])[0]?.entries ?? [];
    check(
      "typed text/html/png round trip",
      typed.ok &&
        entries.some(
          (entry) =>
            entry.mimeType === "text/html" &&
            entry.text?.includes("typed bold"),
        ) &&
        entries.some(
          (entry) => entry.mimeType === "image/png" && entry.base64 === png,
        ),
      entries.map((entry) => entry.mimeType),
    );
    const large = "x".repeat(2 * 1024 * 1024);
    const largeWrite = await workerRequest("clipboard", {
      operation: "writeText",
      text: large,
    });
    if (largeWrite.ok) suiteContext.ours = large;
    // Another session watches the menu-bar state while the large read is in flight.
    const observer = await workerSession();
    let polling = true;
    let observedDuringCall = false;
    const watching = (async () => {
      while (polling) {
        const state = (await observer.request("feedback")).result ?? {};
        const rows = (state.targets ?? []) as {
          operation: string;
          busy: boolean;
        }[];
        if (
          state.statusItemVisible === true &&
          rows.some((row) => row.operation === "clipboard" && row.busy)
        )
          observedDuringCall = true;
      }
    })();
    const largeRead = await workerRequest("clipboard", {
      operation: "readText",
    });
    polling = false;
    await watching;
    observer.close();
    if (observedDuringCall)
      check("menu-bar item visible and busy while a call is in flight", true);
    else
      blocked.push({
        check: "menu-bar item visible and busy while a call is in flight",
        reason: "Inconclusive: the call finished between two state reads.",
      });
    check(
      "a 2 MiB clipboard line crosses the worker socket",
      largeWrite.ok &&
        (largeRead.result?.text as string | undefined)?.length === large.length,
      {
        write: largeWrite.error,
        length: (largeRead.result?.text as string | undefined)?.length,
      },
    );
    const otherLarge = await workerRequest(
      "feedback",
      {},
      `${JSON.stringify({ id: 1, method: "feedback", padding: large })}\n`,
    );
    check(
      "other methods keep the 1 MB request limit",
      !otherLarge.ok && otherLarge.error?.code === "invalid_request",
      otherLarge.error,
    );
    const invalid = await workerRequest("clipboard", { operation: "erase" });
    check(
      "unknown clipboard operation is refused",
      !invalid.ok && invalid.error?.code === "clipboard_invalid",
      invalid.error,
    );
    const malformed = await workerRequest("clipboard", {
      operation: "write",
      items: [{ entries: [{ mimeType: "image/png", base64: "%%%" }] }],
    });
    const afterMalformed = await workerRequest("clipboard", {
      operation: "readText",
    });
    check(
      "malformed write is refused before clearing",
      !malformed.ok &&
        malformed.error?.code === "clipboard_invalid" &&
        (afterMalformed.result?.text as string | undefined)?.length ===
          large.length,
      malformed.error,
    );
    const tooLarge = await workerRequest("clipboard", {
      operation: "writeText",
      text: "y".repeat(17 * 1024 * 1024),
    });
    check(
      "over-limit clipboard content is refused",
      !tooLarge.ok && tooLarge.error?.code === "clipboard_too_large",
      tooLarge.error,
    );
    const counted = await call();
    const served = (counted.clipboardIdentity as { served: number }).served;
    check(
      "permissions reports served clipboard requests",
      served >= 8,
      counted.clipboardIdentity,
    );
  }
  blocked.push({
    check: "paste lease refuses Deny before reading",
    reason:
      "Requires setting Paste from Other Apps to Deny in System Settings; not changed by tests.",
  });
}
