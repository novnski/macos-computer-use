import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { FixtureState, Reply } from "./native-actions.js";
import {
  type Attempt,
  type FullObservation,
  inTree,
  waitForForm,
} from "./native-actions-case-35-readiness.js";

type Image = {
  error?: unknown;
  captureId?: string;
  contentIndex?: number;
  windowId?: number;
  mimeType?: string;
  pixelWidth?: number;
  pixelHeight?: number;
  actedSince?: boolean;
};
type Context = {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  until: typeof import("./native-actions.js").until;
  state: typeof import("./native-actions.js").state;
  client: typeof import("./native-actions.js").client;
  dir: typeof import("./native-actions.js").dir;
  stopAfterRecoveryFailure: typeof import("./native-actions.js").stopAfterRecoveryFailure;
};

export async function scenario35(context: Context) {
  const {
    fixtureCommand,
    until,
    state,
    client,
    dir,
    stopAfterRecoveryFailure,
  } = context;
  const attempts: Attempt[] = [];
  const evidence: Record<string, unknown> = {
    attempts,
    actionAttempted: false,
  };
  const opened = (value: FixtureState) =>
    value.events.filter((event) => event.kind === "details_opened").length;
  let before: FixtureState | undefined;
  let after: FixtureState | undefined;
  let observation: FullObservation | undefined;
  let formWindowId: number | undefined;
  let reply: Reply | undefined;
  let raw: Awaited<ReturnType<typeof client.callTool>> | undefined;
  let diagnostic: Reply | undefined;
  let zoom: Reply | undefined;
  let zoomIsError = false;
  let imageBytes: Buffer | undefined;
  let failure: unknown;
  let actionAttempted = false;
  let formCommandConfirmed = false;

  try {
    await fixtureCommand("form");
    formCommandConfirmed = true;
    const ready = await waitForForm(context, attempts);
    before = ready.fixture;
    observation = ready.observation;
    formWindowId = ready.formWindow.windowId;
    evidence.formWindowReadback = {
      source: ready.formWindowSource,
      ...ready.formWindow,
    };
    evidence.before = before;
    evidence.beforeObservation = observation;
    evidence.actionAttempted = actionAttempted = true;
    const started = performance.now();
    try {
      raw = await client.callTool({
        name: "macos_click",
        arguments: {
          observationId: observation.observationId,
          elementId: ready.target.elementId,
          includeScreenshot: true,
          summary: "case35.capture-diagnostic",
        },
      });
      reply = raw.structuredContent as Reply;
      evidence.reply = reply;
      const shotError = (
        reply.data?.screenshot as
          | {
              error?: { case35CaptureDiagnostic?: unknown };
            }
          | undefined
      )?.error;
      evidence.case35CaptureDiagnostic = shotError?.case35CaptureDiagnostic ?? {
        available: false,
        reason:
          "capture succeeded, failed other than window_not_found, or the VM fixture gate was inactive",
      };
      evidence.content = raw.content.map((item) => ({ type: item.type }));
    } catch (error) {
      evidence.actionError = String(error);
    }
    evidence.actionMs = performance.now() - started;
    try {
      await writeFile(
        resolve(dir, "case35-sheet-capture-evidence.json"),
        JSON.stringify(evidence, null, 2),
      );
    } catch (error) {
      failure ??= error;
    }
  } catch (error) {
    failure = error;
  }

  // Passive readback is attempted even if the action reply was lost. Never send the click again.
  if (actionAttempted && before) {
    try {
      after = await until(
        state,
        (value) => opened(value) > opened(before!),
        "case35 details event",
        3000,
      );
      await Bun.sleep(250);
      after = await state();
    } catch (error) {
      evidence.readbackError = String(error);
      try {
        after = await state();
      } catch (readError) {
        evidence.stateError = String(readError);
      }
    }
    evidence.after = after;
    const shot = reply?.data?.screenshot as Image | undefined;
    if (raw && shot && Number.isSafeInteger(shot.contentIndex)) {
      const item = raw.content[shot.contentIndex!];
      if (item?.type === "image" && typeof item.data === "string") {
        imageBytes = Buffer.from(item.data, "base64");
        try {
          const imagePath = resolve(dir, "case35-sheet-capture.png");
          await writeFile(imagePath, imageBytes);
          evidence.imagePath = imagePath;
          evidence.imageBytes = imageBytes.length;
        } catch (error) {
          evidence.imageWriteError = String(error);
          failure ??= error;
        }
      }
    }
    // Zoom passively checks the session still retains this unacted-on capture. It does not
    // dispatch input or prove the separate observation token can authorize an action.
    if (
      shot?.captureId &&
      Number(shot.pixelWidth) > 0 &&
      Number(shot.pixelHeight) > 0
    ) {
      try {
        const result = await client.callTool({
          name: "macos_zoom",
          arguments: {
            imageRegion: {
              x: 0,
              y: 0,
              width: Math.min(10, shot.pixelWidth!),
              height: Math.min(10, shot.pixelHeight!),
            },
            windowId: shot.windowId,
          },
        });
        zoomIsError = result.isError === true;
        if (result.structuredContent) zoom = result.structuredContent as Reply;
        else
          for (const item of result.content) {
            if (item.type !== "text") continue;
            try {
              const parsed = JSON.parse(item.text) as Reply;
              if (typeof parsed?.ok === "boolean") {
                zoom = parsed;
                break;
              }
            } catch {
              /* Image responses may include additional non-JSON text. */
            }
          }
        evidence.zoom = {
          isError: result.isError,
          reply: zoom,
          contentTypes: result.content.map((item) => item.type),
        };
      } catch (error) {
        evidence.zoomError = String(error);
      }
    }
    // This fresh look retires the action's IDs. Keep the original reply above, first.
    try {
      const fresh = await client.callTool({
        name: "macos_observe",
        arguments: {
          app: String(before.pid),
          format: "json",
          limit: 1200,
          depth: 30,
        },
      });
      diagnostic = fresh.structuredContent as Reply;
      evidence.freshObservation = {
        isError: fresh.isError,
        structured: diagnostic,
      };
      evidence.actionIdsRetiredByFreshObservation =
        diagnostic?.ok === true &&
        typeof reply?.data?.observationId === "string";
    } catch (error) {
      evidence.freshObservationError = String(error);
    }
  } else {
    try {
      after = await state();
      evidence.after = after;
    } catch (error) {
      evidence.stateError = String(error);
    }
  }
  try {
    await writeFile(
      resolve(dir, "case35-sheet-capture-evidence.json"),
      JSON.stringify(evidence, null, 2),
    );
  } catch (error) {
    failure ??= error;
  }

  if (!failure) {
    try {
      assert.ok(
        before && after && observation && formWindowId && raw && reply,
        "case35 action did not return an interpretable result",
      );
      assert.notEqual(
        raw.isError,
        true,
        "MCP marked action response as an error",
      );
      assert.equal(reply.ok, true, JSON.stringify(reply.error));
      assert.equal(
        reply.data?.dispatched,
        true,
        "case35 dispatch must be confirmed",
      );
      assert.equal(
        opened(after) - opened(before),
        1,
        "case35 opens the sheet exactly once",
      );
      assert.equal(
        after.detailsSheet,
        true,
        "fixture confirms the sheet is open",
      );
      const shot = reply.data?.screenshot as Image | undefined;
      assert.ok(shot, "missing screenshot metadata");
      assert.equal(shot.error, undefined, JSON.stringify(shot.error));
      assert.equal(
        reply.data?.requiresObservation,
        false,
        "returned IDs must be advertised as live",
      );
      const axId = reply.data?.observationId;
      const captureId = shot.captureId;
      assert.ok(
        typeof axId === "string" && axId.length > 0,
        "missing successor observationId",
      );
      assert.ok(
        typeof captureId === "string" && captureId.length > 0,
        "missing captureId",
      );
      assert.notEqual(
        axId,
        captureId,
        "successor and capture IDs must be distinct",
      );
      assert.notEqual(
        axId,
        observation.observationId,
        "successor must replace the input ID",
      );
      assert.notEqual(
        captureId,
        observation.observationId,
        "capture must replace the input ID",
      );
      assert.ok(
        Number(reply.data?.expiresInMs) > 0,
        "successor must have remaining lifetime",
      );
      assert.equal(shot.actedSince, false);
      assert.equal(
        shot.windowId,
        formWindowId,
        "capture must show the form window",
      );
      assert.ok(
        Number.isSafeInteger(shot.contentIndex) && shot.contentIndex! >= 0,
        "invalid image contentIndex",
      );
      const image = raw.content[shot.contentIndex!];
      assert.ok(
        image?.type === "image",
        "contentIndex must point to image content",
      );
      assert.equal(image.mimeType, "image/png");
      assert.equal(shot.mimeType, "image/png");
      assert.ok(imageBytes && imageBytes.length > 1000, "missing image data");
      assert.equal(
        imageBytes.subarray(0, 8).toString("hex"),
        "89504e470d0a1a0a",
        "invalid PNG signature",
      );
      assert.equal(
        imageBytes.subarray(12, 16).toString("ascii"),
        "IHDR",
        "invalid PNG header",
      );
      assert.equal(
        imageBytes.subarray(-12).toString("hex"),
        "0000000049454e44ae426082",
        "invalid PNG end marker",
      );
      assert.equal(
        imageBytes.toString("base64"),
        image.data,
        "image data must be valid base64",
      );
      assert.ok(Number(shot.pixelWidth) > 0 && Number(shot.pixelHeight) > 0);
      assert.equal(imageBytes.readUInt32BE(16), shot.pixelWidth);
      assert.equal(imageBytes.readUInt32BE(20), shot.pixelHeight);
      assert.equal(zoomIsError, false, "MCP marked zoom as an error");
      assert.ok(zoom && zoom.ok === true, JSON.stringify(zoom?.error));
      assert.equal(
        zoom.data?.captureId,
        captureId,
        "capture must remain retained in the action session",
      );
      assert.equal(
        zoom.data?.actedSince,
        false,
        "no later input may use the capture",
      );
      const listed = (reply.data?.elements as string[] | undefined) ?? [];
      assert.ok(
        listed.some((line) => line.includes("Details OK")),
        listed.join("\n"),
      );
      assert.ok(
        Number(reply.data?.elementsTotal) > listed.length,
        JSON.stringify(reply.data),
      );
      assert.match(String(reply.data?.message), /observe for the rest/);
      assert.ok(
        diagnostic && diagnostic.ok === true,
        JSON.stringify(diagnostic?.error),
      );
      const fresh = diagnostic.data as unknown as FullObservation;
      assert.equal(fresh.app?.pid, before.pid);
      assert.equal(fresh.truncated, false);
      assert.notEqual(fresh.truncatedByTime, true);
      assert.equal(fresh.appUnresponsive == null, true);
      assert.notEqual(fresh.intervention?.requiresRequery, true);
      assert.ok(
        fresh.windows?.some(
          (window) =>
            window.windowId === formWindowId &&
            window.match === "window_id" &&
            window.onScreen,
        ),
      );
      const form = fresh.elements.find(
        (element) =>
          element.role === "AXWindow" && element.title === "Long Form",
      );
      const sheet = fresh.elements.find(
        (element) => element.role === "AXSheet",
      );
      const ok = fresh.elements.find(
        (element) =>
          element.role === "AXButton" && element.title === "Details OK",
      );
      assert.ok(
        form &&
          sheet &&
          ok &&
          inTree(sheet, form, fresh.elements) &&
          inTree(ok, sheet, fresh.elements),
        "fresh complete read must contain the form, sheet, and its button",
      );
    } catch (error) {
      failure = error;
    }
  }

  const observedEffect =
    !!before &&
    !!after &&
    before.pid === after.pid &&
    opened(after) - opened(before) === 1 &&
    after.detailsSheet === true;
  const provedRefusal =
    !!reply &&
    reply.ok === false &&
    (reply.error?.details?.outcome === "refused" ||
      reply.error?.details?.delivery === "not_delivered") &&
    !!before &&
    !!after &&
    before.pid === after.pid &&
    opened(after) === opened(before) &&
    after.detailsSheet === false;
  const cleanupSafe = actionAttempted
    ? observedEffect || provedRefusal
    : formCommandConfirmed && !!after;
  evidence.actionEffectConfirmed = observedEffect;
  evidence.actionRefusalConfirmed = provedRefusal;
  if (
    actionAttempted &&
    (!reply ||
      (reply.ok && reply.data?.dispatched !== true) ||
      (!reply.ok && !provedRefusal) ||
      (!observedEffect && !provedRefusal))
  ) {
    stopAfterRecoveryFailure(
      "case35 action delivery/effect is uncertain; do not replay",
    );
  }
  if (cleanupSafe) {
    try {
      await fixtureCommand("closeform");
      evidence.cleanup = "closed";
    } catch (error) {
      evidence.cleanup = { error: String(error) };
      stopAfterRecoveryFailure("case35 fixture cleanup failed");
      failure ??= error;
    }
  } else {
    evidence.cleanup = "skipped: outcome or fixture state is uncertain";
    stopAfterRecoveryFailure(
      "case35 state is unreadable or action outcome is uncertain; do not replay",
    );
    failure ??= new Error("case35 cleanup was unsafe");
  }
  if (failure) evidence.failure = String(failure);
  try {
    await writeFile(
      resolve(dir, "case35-sheet-capture-evidence.json"),
      JSON.stringify(evidence, null, 2),
    );
  } catch (error) {
    failure ??= error;
  }
  if (failure) throw failure;
  return {
    shown: reply?.data?.elementsShown,
    total: reply?.data?.elementsTotal,
  };
}
