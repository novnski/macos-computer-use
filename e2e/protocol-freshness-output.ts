// Real structured-off MCP output shapes must publish only the look actually exposed.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { validateImage } from "./image-validate.js";

type Item = { type: string; text?: string; uri?: string };
type Response = {
  result: { isError?: boolean; structuredContent?: unknown };
  content: Item[];
  texts: string[];
  links: Item[];
};
export async function verifyFreshnessOutput(context: {
  connect: (name: string, extra?: Record<string, string>) => Promise<Client>;
  call: (
    client: Client,
    name: string,
    args?: Record<string, unknown>,
  ) => Promise<Response>;
  app: string;
  fixtureState: string;
  artifact: string;
  records: Record<string, unknown>;
}) {
  const { connect, call, app, fixtureState, artifact, records } = context;
  const evidence: Record<string, unknown> = {};
  records.freshnessOutput = evidence;
  const read = async () =>
    JSON.parse(await readFile(fixtureState, "utf8")) as { clicks: number };
  const actor = await connect("freshness-actor");
  const linked = await connect("freshness-linked", {
    MACOS_COMPUTER_USE_STRUCTURED_CONTENT: "off",
    MACOS_COMPUTER_USE_RESULT_LINK_CHARS: "24000",
    MACOS_COMPUTER_USE_IMAGE_OUTPUT: "inline",
  });
  const fileRoot = resolve(artifact, "freshness-file-output");
  const file = await connect("freshness-file", {
    MACOS_COMPUTER_USE_STRUCTURED_CONTENT: "off",
    MACOS_COMPUTER_USE_IMAGE_OUTPUT: "file",
    MACOS_COMPUTER_USE_GATEWAY_DIR: fileRoot,
  });
  const menu = {
    action: "invoke",
    app,
    path: ["Actions", "Increment Protocol"],
  };
  const baseline = await call(actor, "macos_observe", {
    app,
    limit: 20,
    format: "json",
  });
  assert.notEqual(baseline.result.isError, true, baseline.texts[0]);
  const baselineData = baseline.result.structuredContent as
    | { data?: { windows?: { windowId: number }[] } }
    | undefined;
  const windowId = baselineData?.data?.windows?.[0]?.windowId;
  assert(windowId, "fixture window is observed");
  const raise = await call(actor, "macos_window", {
    app,
    operation: "raise",
    windowId,
  });
  assert.notEqual(raise.result.isError, true, raise.texts[0]);
  const raiseData = raise.result.structuredContent as
    | { data?: { dispatched?: boolean } }
    | undefined;
  assert.equal(raiseData?.data?.dispatched, true);
  const blocked = async (who: Client) => {
    const before = (await read()).clicks;
    const reply = await call(who, "macos_menu", menu);
    assert.equal(reply.result.isError, true, "gated command must refuse");
    const text = reply.texts.join("\n");
    assert.match(text, /observation_required/);
    assert.equal(
      (await read()).clicks,
      before,
      "no menu action before published look",
    );
    return text;
  };
  evidence.blockedLinked = await blocked(linked);
  evidence.blockedFile = await blocked(file);

  const look = await call(linked, "macos_observe", { app, limit: 2000 });
  assert.notEqual(look.result.isError, true, look.texts[0]);
  assert.equal(
    look.result.structuredContent,
    undefined,
    "structured output really is disabled",
  );
  const id = /observationId=([0-9a-f-]{36})/.exec(look.texts.join("\n"))?.[1];
  assert(id, "visible result head contains the observation ID");
  assert.equal(look.links.length, 1, "long observation is actually linked");
  const uri = look.links[0]?.uri;
  assert(
    typeof uri === "string" && uri.startsWith("macos-computer-use://results/"),
  );
  const resource = await linked.readResource({ uri });
  const complete = resource.contents.find((item) => "text" in item)?.text;
  assert(
    typeof complete === "string" &&
      complete.length > 24000 &&
      complete.includes(id),
  );
  evidence.linked = {
    id,
    uri,
    bytes: complete.length,
    sha256: createHash("sha256").update(complete).digest("hex"),
  };
  const beforeLinked = (await read()).clicks;
  const linkedAction = await call(linked, "macos_menu", menu);
  assert.notEqual(linkedAction.result.isError, true, linkedAction.texts[0]);
  let deadline = Date.now() + 5000;
  while ((await read()).clicks === beforeLinked && Date.now() < deadline)
    await Bun.sleep(30);
  assert.equal(
    (await read()).clicks,
    beforeLinked + 1,
    "linked look permits exactly one action",
  );

  const shot = await call(file, "macos_screenshot", { app, windowId });
  assert.notEqual(shot.result.isError, true, shot.texts[0]);
  assert.equal(shot.result.structuredContent, undefined);
  const parsed = shot.texts.map((text) => {
    try {
      return JSON.parse(text);
    } catch {
      return {};
    }
  });
  const metadata = parsed.find(
    (value) => value.ok === true && value.data?.captureId,
  )?.data;
  const imageFile = parsed.find((value) => value.imageFile)?.imageFile as
    | { path?: string; bytes?: number }
    | undefined;
  assert.match(metadata?.captureId ?? "", /^[0-9a-f-]{36}$/);
  assert(
    imageFile &&
      typeof imageFile.path === "string" &&
      imageFile.path.startsWith(`${fileRoot}/`),
    "image file stays in the owned gateway directory",
  );
  const bytes = await readFile(imageFile.path);
  assert.equal(bytes.length, imageFile.bytes);
  const image = validateImage(bytes);
  assert.equal(image.mimeType, "image/png");
  assert.equal(image.width, metadata.pixelWidth);
  assert.equal(image.height, metadata.pixelHeight);
  evidence.file = {
    captureId: metadata.captureId,
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  const beforeFile = (await read()).clicks;
  const fileAction = await call(file, "macos_menu", menu);
  assert.notEqual(fileAction.result.isError, true, fileAction.texts[0]);
  deadline = Date.now() + 5000;
  while ((await read()).clicks === beforeFile && Date.now() < deadline)
    await Bun.sleep(30);
  assert.equal(
    (await read()).clicks,
    beforeFile + 1,
    "file-backed screenshot permits one action",
  );

  // A historical zoom may still return old pixels, but must never publish that old family as
  // a new look after another window mutation.
  const raiseAgain = await call(actor, "macos_window", {
    app,
    operation: "raise",
    windowId,
  });
  assert.notEqual(raiseAgain.result.isError, true, raiseAgain.texts[0]);
  const again = raiseAgain.result.structuredContent as
    | { data?: { dispatched?: boolean } }
    | undefined;
  assert.equal(again?.data?.dispatched, true);
  const historical = await call(file, "macos_zoom", {
    imageRegion: { x: 0, y: 0, width: 32, height: 32 },
  });
  assert.notEqual(historical.result.isError, true, historical.texts[0]);
  const oldRows = historical.texts.map((text) => {
    try {
      return JSON.parse(text);
    } catch {
      return {};
    }
  });
  const old = oldRows.find(
    (value) => value.ok === true && value.data?.captureId,
  )?.data;
  const oldFile = oldRows.find((value) => value.imageFile)?.imageFile as
    | { path?: string }
    | undefined;
  assert.equal(old?.captureId, metadata.captureId);
  assert.equal(
    old?.actedSince,
    true,
    "zoom explicitly reports historical pixels",
  );
  assert(
    oldFile &&
      typeof oldFile.path === "string" &&
      oldFile.path.startsWith(`${fileRoot}/`),
  );
  assert.equal(
    validateImage(await readFile(oldFile.path)).mimeType,
    "image/png",
  );
  evidence.historical = {
    captureId: old.captureId,
    actedSince: old.actedSince,
  };
  evidence.blockedAfterHistoricalZoom = await blocked(file);
  const freshAgain = await call(file, "macos_observe", {
    app,
    limit: 20,
    format: "json",
  });
  assert.notEqual(freshAgain.result.isError, true, freshAgain.texts[0]);
  const fresh = JSON.parse(freshAgain.texts[0] ?? "{}");
  assert.match(fresh.data?.observationId ?? "", /^[0-9a-f-]{36}$/);
  const beforeRecovery = (await read()).clicks;
  const recoveredAction = await call(file, "macos_menu", menu);
  assert.notEqual(
    recoveredAction.result.isError,
    true,
    recoveredAction.texts[0],
  );
  deadline = Date.now() + 5000;
  while ((await read()).clicks === beforeRecovery && Date.now() < deadline)
    await Bun.sleep(30);
  assert.equal(
    (await read()).clicks,
    beforeRecovery + 1,
    "a new explicit look permits recovery",
  );
  evidence.count = (await read()).clicks;
}
