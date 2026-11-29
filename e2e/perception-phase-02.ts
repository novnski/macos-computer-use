import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { queryWorker } from "../src/native.js";
import { validateImage } from "./image-validate.js";
import type { Content, ImageMeta, Structured } from "./perception.js";
import { gatewayDir as gatewayDirectory, socketPath } from "./socket-dir.js";
import { removeStoppedSocket } from "./test-worker.js";
export async function phase2(suiteContext: {
  connect: typeof import("./perception.js").connect;
  server: string;
  sessions: typeof import("./perception.js").sessions;
  catalog: typeof import("./perception.js").catalog;
  ok: typeof import("./perception.js").ok;
  app: typeof import("./perception.js").app;
  check: typeof import("./perception.js").check;
  shapeWindow: number;
  root: typeof import("./perception.js").root;
  textOf: typeof import("./perception.js").textOf;
  dir: typeof import("./perception.js").dir;
  measure: typeof import("./perception.js").measure;
  common: typeof import("./perception.js").common;
  after: {
    client: Client;
    call: (
      name: string,
      args?: Record<string, unknown>,
    ) => Promise<{
      content: Content[];
      structured: Structured | undefined;
      isError: boolean;
      ms: number;
    }>;
    stderr: () => string;
  };
  metaOf: typeof import("./perception.js").metaOf;
  imageOf: typeof import("./perception.js").imageOf;
  fails: typeof import("./perception.js").fails;
}) {
  const {
    connect,
    server,
    sessions,
    catalog,
    ok,
    app,
    check,
    shapeWindow,
    root,
    textOf,
    dir,
    measure,
    common,
    after,
    metaOf,
    imageOf,
    fails,
  } = suiteContext;

  const claude = await connect(server, {}, { name: "claude-code" });
  sessions.push(claude);
  const claudeCatalog = await catalog(
    claude,
    "after full, as Claude Code (auto)",
  );
  const claudeObserve = await ok(claude, "macos_observe", { app });
  check(
    "Claude Code (auto) keeps output schemas and structuredContent",
    claudeCatalog.tools.some((tool) => tool.outputSchema !== undefined) &&
      claudeObserve.structured?.ok === true,
  );
  await claude.client.close();
  sessions.pop();
  const codexOn = await connect(
    server,
    { MACOS_COMPUTER_USE_STRUCTURED_CONTENT: "on" },
    { name: "codex-mcp-client" },
  );
  sessions.push(codexOn);
  const forcedOn = await ok(codexOn, "macos_observe", { app });
  await codexOn.client.close();
  sessions.pop();
  const inlineGateway = await connect(
    server,
    { MACOS_COMPUTER_USE_IMAGE_OUTPUT: "inline" },
    { name: "macos-computer-use-gateway" },
  );
  sessions.push(inlineGateway);
  const forcedInline = await ok(inlineGateway, "macos_screenshot", {
    app,
    windowId: shapeWindow,
  });
  await inlineGateway.client.close();
  sessions.pop();
  check(
    "the variables override auto for Codex and the gateway",
    forcedOn.structured?.ok === true &&
      forcedInline.content.some((item) => item.type === "image"),
  );

  // Through the real gateway (Executor's route): images become private files with a path.
  const gatewayDir = gatewayDirectory();
  const gatewaySocket = socketPath();
  // Exercise the gateway's production worker transport. connect() otherwise forces the
  // development-only stdio worker into the detached gateway process (capture times out on 14).
  const gatewayEnv = {
    MACOS_COMPUTER_USE_GATEWAY_DIR: gatewayDir,
    MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
    MACOS_COMPUTER_USE_SOCKET_PATH: gatewaySocket,
  };
  const gateway = await connect(server, gatewayEnv, {
    name: "executor",
    kind: "gateway",
  });
  try {
    const opened = JSON.parse(
      textOf(await ok(gateway, "session_open", {})),
    ) as { session_id: string; serverPid: number };
    const session_id = opened.session_id;
    await Bun.write(
      resolve(dir, "gateway-permissions.json"),
      JSON.stringify(
        await ok(gateway, "macos_permissions", { session_id }),
        null,
        2,
      ),
    );
    const gatewayShot = await measure(
      gateway,
      "after-gateway",
      "screenshot default",
      "macos_screenshot",
      { session_id, app, windowId: shapeWindow },
    );
    await measure(
      gateway,
      "after-gateway",
      "observe+screenshot default",
      "macos_observe",
      { session_id, app, includeScreenshot: true },
    );
    await measure(
      gateway,
      "after-gateway",
      "observe default",
      "macos_observe",
      {
        session_id,
        app,
      },
    );
    await measure(
      gateway,
      "after-gateway",
      "permissions",
      "macos_permissions",
      {
        session_id,
      },
    );
    const fileText = gatewayShot.reply.content.find(
      (item) => item.type === "text" && item.text.includes('"imageFile"'),
    );
    const file = (
      JSON.parse(fileText?.type === "text" ? fileText.text : "{}") as {
        imageFile?: {
          path: string;
          width: number;
          height: number;
          bytes: number;
        };
      }
    ).imageFile;
    assert.ok(file, "gateway screenshot names an image file");
    const fileStat = await stat(file.path);
    const dirStat = await stat(dirname(file.path));
    const saved = validateImage(await readFile(file.path));
    check(
      "through the gateway the image is a private file, not inline base64",
      !gatewayShot.reply.content.some((item) => item.type === "image") &&
        file.path.startsWith(resolve(gatewayDir, "images")) &&
        (fileStat.mode & 0o777) === 0o600 &&
        (dirStat.mode & 0o777) === 0o700 &&
        saved.width === file.width &&
        saved.height === file.height &&
        fileStat.size === file.bytes,
      { file, mode: (fileStat.mode & 0o777).toString(8) },
    );
    await ok(gateway, "session_close", { session_id });
    let removed = false;
    for (let attempt = 0; attempt < 40 && !removed; attempt++) {
      removed = !existsSync(dirname(file.path));
      if (!removed) await Bun.sleep(100);
    }
    check("closing the gateway session removes its image files", removed, {
      directory: dirname(file.path),
    });
  } finally {
    await gateway.client.close().catch(() => {});
    try {
      const control = productLaunch(root, "gateway", {
        ...process.env,
        ...gatewayEnv,
      });
      execFileSync(control.command, [...control.args, "--stop"], {
        env: control.env,
      });
    } catch {}
    await rm(gatewayDir, { recursive: true, force: true });
    await queryWorker("shutdown_if_idle", gatewaySocket).catch(() => {});
    await removeStoppedSocket(
      gatewaySocket,
      () => queryWorker("permissions", gatewaySocket),
      5000,
    ).catch(() => false);
  }

  // Before-equivalent and new requests at the fixture's default size.
  const windowId = await common(after, "after", "default");
  const legacy = { maxLongEdge: 8192, maxPixels: 40000000 };
  const fullShot = await measure(
    after,
    "after",
    "screenshot default, full density",
    "macos_screenshot",
    { app, windowId, ...legacy },
  );
  const fullMeta = metaOf<ImageMeta>(fullShot.reply);
  check(
    "full-density option returns the capture unscaled",
    Number.isInteger(fullMeta.pixelWidth) &&
      Number.isInteger(fullMeta.pixelHeight) &&
      fullMeta.pixelWidth > 0 &&
      fullMeta.pixelHeight > 0 &&
      fullMeta.pixelWidth === fullMeta.sourcePixelWidth &&
      fullMeta.pixelHeight === fullMeta.sourcePixelHeight,
    fullMeta,
  );
  const jpeg = await measure(
    after,
    "after",
    "screenshot default, jpeg 80",
    "macos_screenshot",
    { app, windowId, format: "jpeg" },
  );
  await writeFile(resolve(dir, "after-jpeg.jpg"), imageOf(jpeg.reply).bytes);
  const json = await measure(
    after,
    "after",
    "observe default, json",
    "macos_observe",
    { app, format: "json" },
  );
  const interactive = await measure(
    after,
    "after",
    "observe default, interactive",
    "macos_observe",
    { app, filter: "interactive" },
  );
  await measure(after, "after", "find Increment", "macos_find", {
    app,
    role: "button",
    title: "Increment",
  });

  // JPEG and invalid options first: the zoom checks below use the next PNG capture.
  const jpegReply = await ok(after, "macos_screenshot", {
    app,
    windowId,
    format: "jpeg",
    quality: 70,
  });
  const jpegImage = imageOf(jpegReply);
  const jpegInfo = validateImage(jpegImage.bytes);
  const jpegMeta = metaOf<ImageMeta>(jpegReply);
  const jpegPath = resolve(dir, "after-jpeg-quality70.jpg");
  const decodedPath = resolve(dir, "after-jpeg-quality70-decoded.png");
  await writeFile(jpegPath, jpegImage.bytes);
  // Ask macOS to decode the actual JPEG, then fully validate its re-encoded PNG pixels.
  const decoderOutput = execFileSync(
    "/usr/bin/sips",
    ["-s", "format", "png", jpegPath, "--out", decodedPath],
    { encoding: "utf8" },
  );
  await writeFile(
    resolve(dir, "after-jpeg-quality70-decode.txt"),
    decoderOutput,
  );
  const decodedInfo = validateImage(await readFile(decodedPath));
  check(
    "jpeg decodes within the image limits and matches its metadata",
    jpegInfo.mimeType === "image/jpeg" &&
      jpegImage.image.mimeType === "image/jpeg" &&
      jpegMeta.mimeType === "image/jpeg" &&
      decodedInfo.mimeType === "image/png" &&
      jpegInfo.width === jpegMeta.pixelWidth &&
      jpegInfo.height === jpegMeta.pixelHeight &&
      decodedInfo.width === jpegInfo.width &&
      decodedInfo.height === jpegInfo.height &&
      Math.max(jpegInfo.width, jpegInfo.height) <= 1568 &&
      jpegInfo.width * jpegInfo.height <= 1_150_000 &&
      jpegInfo.width <= jpegMeta.sourcePixelWidth &&
      jpegInfo.height <= jpegMeta.sourcePixelHeight &&
      jpegImage.bytes.length <= 16 * 1024 * 1024,
    {
      jpegInfo,
      decodedInfo,
      jpegMeta,
      jpegBytes: jpegImage.bytes.length,
      fullPngBytes: imageOf(fullShot.reply).bytes.length,
    },
  );
  for (const bad of [{ scale: 0 }, { maxLongEdge: 10 }, { quality: 101 }]) {
    const refused = await fails(after, "macos_screenshot", {
      app,
      windowId,
      ...bad,
    });
    check(
      `invalid image option ${JSON.stringify(bad)} is refused before capture`,
      refused.code === undefined || refused.code === "invalid_input",
      refused,
    );
  }

  // Screenshot: default size limits, metadata and real pixels.
  const shotReply = await ok(after, "macos_screenshot", { app, windowId });
  const shot = imageOf(shotReply);
  const meta = metaOf<ImageMeta>(shotReply);
  return { windowId, legacy, json, interactive, shot, meta };
}
