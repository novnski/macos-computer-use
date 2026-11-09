// Independent guest bootstrap gate. No retirement patch, model client or paid request is used.
import assert from "node:assert/strict";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  fileDigest,
  verifyFrozenBaseline,
} from "../scripts/frozen-legacy-baseline.js";
import {
  cleanEnvironment,
  command,
  json,
  object,
  vmIdentity,
} from "./rust-release-performance-model.js";
import { processProbe, usage } from "./rust-release-performance-resources.js";
import { rawLegacy } from "./rust-release-performance-transport.js";

const vm = await vmIdentity(); // Fails on the host before copying or starting any product.
assert.equal(process.arch, "arm64");
assert.match(vm.os, /^27(?:\.|$)/);
const baseline = process.env.MACOS_COMPUTER_USE_LEGACY_BASELINE_ROOT;
const expectedManifest =
  process.env.MACOS_COMPUTER_USE_LEGACY_BASELINE_MANIFEST_SHA256;
assert.ok(
  baseline && isAbsolute(baseline),
  "Explicit staged baseline root is required",
);
assert.match(
  expectedManifest ?? "",
  /^[0-9a-f]{64}$/,
  "Pinned baseline manifest SHA256 is required",
);
const root = resolve(import.meta.dir, "..");
const artifact = resolve(
  root,
  `artifacts/legacy-baseline-verification-${Date.now()}`,
);
await mkdir(artifact, { recursive: false, mode: 0o700 });
const runtime = resolve(artifact, "disposable-runtime");
const privateSocket = await realpath(
  await mkdtemp("/tmp/mcu-baseline-verification-"),
);
const socket = resolve(privateSocket, "worker.sock");
const errors: string[] = [];
const checks: Record<string, unknown>[] = [];
const report: Record<string, unknown> = {
  version: 1,
  suite: "legacy-baseline-verification",
  outcome: "failed",
  vm,
  baseline,
  expectedManifest,
  artifact,
  modelCalls: 0,
  checks,
  errors,
};
let client: Client | undefined;
let transport: StdioClientTransport | undefined;
let mcpPid: number | undefined;
let worker:
  | { pid: number; processStart: string; executable: string }
  | undefined;
let probe: Awaited<ReturnType<typeof processProbe>> | undefined;
let stderr = "";
let stderrOverflow = false;
let bodyPassed = false;

async function deadline<T>(
  operation: Promise<T>,
  milliseconds: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out`)),
          milliseconds,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
async function gone(pid: number) {
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
      throw error;
    }
    const row = await command("/bin/ps", [
      "-p",
      String(pid),
      "-o",
      "stat=",
    ]).catch(() => undefined);
    if (row?.stdout.trim().startsWith("Z")) return true;
    await Bun.sleep(50);
  }
  return false;
}
async function negative(
  name: string,
  change: () => Promise<void>,
  restore: () => Promise<void>,
  reason: RegExp,
) {
  await change();
  let refusal = "";
  try {
    await assert.rejects(async () => {
      try {
        await verifyFrozenBaseline(runtime);
      } catch (error) {
        refusal = String(error);
        throw error;
      }
    }, reason);
  } finally {
    await restore();
  }
  const restored = await verifyFrozenBaseline(runtime);
  assert.equal(restored.manifestDigest.sha256, expectedManifest);
  checks.push({ name, outcome: "passed", refusal });
}
try {
  const frozen = await verifyFrozenBaseline(baseline);
  assert.equal(frozen.manifestDigest.sha256, expectedManifest);
  assert.equal(frozen.manifest.rebuilt, true);
  assert.equal(frozen.manifest.originalBytesRecovered, false);
  assert.equal(
    frozen.manifest.sourceCommit,
    "c7bb87d2ddc83566b4f98755865ab03b86f6a66c",
  );
  report.identity = {
    manifest: frozen.manifestDigest,
    main: frozen.main,
    inventorySha256: frozen.inventorySha256,
    sourceCommit: frozen.manifest.sourceCommit,
  };
  await cp(frozen.root, runtime, {
    recursive: true,
    dereference: false,
    verbatimSymlinks: true,
    preserveTimestamps: true,
  });
  assert.equal(
    (await verifyFrozenBaseline(runtime)).manifestDigest.sha256,
    expectedManifest,
  );
  checks.push({
    name: "complete_original_and_copy_inventory",
    outcome: "passed",
    entries: frozen.manifest.files.length,
  });

  const script = resolve(runtime, "dist/server.js");
  const scriptBytes = await readFile(script);
  const scriptEntry = frozen.manifest.files.find(
    (entry) => entry.path === "dist/server.js",
  );
  assert.ok(scriptEntry?.kind === "file" && scriptEntry.mode !== undefined);
  await negative(
    "changed_file_bytes",
    () =>
      writeFile(
        script,
        Buffer.concat([scriptBytes, Buffer.from("\n// integrity negative\n")]),
      ),
    () => writeFile(script, scriptBytes),
    /Frozen inventory is incomplete or changed/,
  );
  await negative(
    "missing_file",
    () => rm(script),
    async () => {
      await writeFile(script, scriptBytes);
      await chmod(script, scriptEntry.mode);
    },
    /Frozen inventory is incomplete or changed/,
  );
  await negative(
    "changed_file_mode",
    () => chmod(script, scriptEntry.mode ^ 0o111),
    () => chmod(script, scriptEntry.mode),
    /Frozen inventory is incomplete or changed/,
  );
  const manifestPath = resolve(runtime, "baseline-manifest.json");
  const manifestBytes = await readFile(manifestPath);
  const malformedMetadata = [
    {
      name: "rebuilt_missing_mode",
      field: "mode",
      value: undefined,
      reason: /Invalid rebuilt file mode/,
    },
    {
      name: "rebuilt_fractional_mode",
      field: "mode",
      value: 0.5,
      reason: /Invalid rebuilt file mode/,
    },
    {
      name: "rebuilt_out_of_range_mode",
      field: "mode",
      value: 0o1000,
      reason: /Invalid rebuilt file mode/,
    },
    {
      name: "rebuilt_missing_bytes",
      field: "bytes",
      value: undefined,
      reason: /Invalid rebuilt file bytes/,
    },
    {
      name: "rebuilt_malformed_bytes",
      field: "bytes",
      value: "1",
      reason: /Invalid rebuilt file bytes/,
    },
    {
      name: "rebuilt_uppercase_sha256",
      field: "sha256",
      value: "A".repeat(64),
      reason: /Invalid rebuilt file SHA256/,
    },
  ];
  for (const malformed of malformedMetadata) {
    await negative(
      malformed.name,
      async () => {
        const changed = JSON.parse(manifestBytes.toString());
        const entry = changed.files.find(
          (file: { path: string }) => file.path === "dist/server.js",
        );
        assert.ok(entry);
        if (malformed.value === undefined) delete entry[malformed.field];
        else entry[malformed.field] = malformed.value;
        await writeFile(manifestPath, JSON.stringify(changed));
      },
      () => writeFile(manifestPath, manifestBytes),
      malformed.reason,
    );
  }
  try {
    const historical = JSON.parse(manifestBytes.toString());
    delete historical.rebuilt;
    const entry = historical.files.find(
      (file: { path: string }) => file.path === "dist/server.js",
    );
    assert.ok(entry);
    delete entry.mode;
    await writeFile(manifestPath, JSON.stringify(historical));
    await verifyFrozenBaseline(runtime);
    checks.push({ name: "historical_optional_mode", outcome: "passed" });
  } finally {
    await writeFile(manifestPath, manifestBytes);
  }
  assert.equal(
    (await verifyFrozenBaseline(runtime)).manifestDigest.sha256,
    expectedManifest,
  );
  await negative(
    "omitted_manifest_entry",
    async () => {
      const changed = JSON.parse(manifestBytes.toString());
      changed.files = changed.files.filter(
        (entry: { path: string }) => entry.path !== "dist/server.js",
      );
      await writeFile(manifestPath, JSON.stringify(changed));
    },
    () => writeFile(manifestPath, manifestBytes),
    /Frozen inventory is incomplete or changed/,
  );
  const extra = resolve(runtime, "unlisted-negative.txt");
  await negative(
    "extra_file",
    () => writeFile(extra, "extra\n"),
    () => rm(extra),
    /Frozen inventory is incomplete or changed/,
  );
  const outside = resolve(artifact, "outside-marker.txt");
  await writeFile(outside, "not part of the frozen runtime\n");
  const escapingLink = resolve(runtime, "escaping-negative-link");
  await negative(
    "escaping_relative_symlink",
    () => symlink("../outside-marker.txt", escapingLink),
    () => rm(escapingLink),
    /Escaping frozen symlink/,
  );

  probe = await processProbe(root, artifact);
  report.processProbe = probe;
  const node = await realpath(Bun.which("node") ?? "");
  const nodeVersion = (await command(node, ["--version"])).stdout.trim();
  assert.match(nodeVersion, /^v2[2-5]\./);
  const app = resolve(runtime, "build/macOS Computer Use Worker.app");
  const env = {
    ...cleanEnvironment(),
    MACOS_COMPUTER_USE_E2E_VM: "1",
    MACOS_COMPUTER_USE_E2E_RUNTIME: "legacy-baseline",
    MACOS_COMPUTER_USE_PACKAGE_ROOT: runtime,
    MACOS_COMPUTER_USE_APP_PATH: app,
    MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
    MACOS_COMPUTER_USE_SOCKET_PATH: socket,
    // The legacy core profile intentionally hides the readiness tool macos_permissions.
    MACOS_COMPUTER_USE_TOOL_PROFILE: "full",
  };
  const cli = resolve(runtime, "dist/cli.js");
  const cliEntry = frozen.manifest.files.find(
    (entry) => entry.path === "dist/cli.js",
  );
  assert.ok(cliEntry?.kind === "file");
  assert.equal((await fileDigest(cli)).sha256, cliEntry.sha256);
  const cliOutput = await command(node, [cli, "version", "--json"], {
    cwd: runtime,
    env,
    timeout: 15000,
  });
  const cliResult = object(JSON.parse(cliOutput.stdout));
  assert.equal(cliResult.ok, true);
  const version = object(cliResult.data);
  assert.equal(await realpath(String(version.root)), await realpath(runtime));
  assert.equal(await realpath(String(version.app)), await realpath(app));
  assert.equal(version.layout, "package");
  report.cli = {
    command: [node, cli, "version", "--json"],
    identity: version,
    cli: await fileDigest(cli),
    node: { path: node, version: nodeVersion, ...(await fileDigest(node)) },
  };
  checks.push({ name: "verified_legacy_cli_identity", outcome: "passed" });

  client = new Client({ name: "legacy-baseline-verification", version: "1" });
  transport = new StdioClientTransport({
    command: node,
    args: [resolve(runtime, "dist/server.js")],
    cwd: runtime,
    env,
    stderr: "pipe",
  });
  transport.stderr?.on("data", (bytes: Buffer) => {
    stderrOverflow ||= Buffer.byteLength(stderr) + bytes.length > 65536;
    stderr = `${stderr}${bytes}`.slice(-65536);
  });
  await deadline(client.connect(transport), 20000, "MCP initialize");
  mcpPid = transport.pid ?? undefined;
  assert.ok(mcpPid);
  const mcpOwner = await usage(probe.binary, mcpPid);
  assert.equal(await realpath(mcpOwner.executable), node);
  const server = client.getServerVersion();
  assert.ok(server?.name && server.version);
  const listed = await deadline(client.listTools(), 10000, "MCP listTools");
  for (const name of ["js", "macos_permissions", "macos_observe"])
    assert.ok(
      listed.tools.some((tool) => tool.name === name),
      `Missing public tool ${name}`,
    );
  const permissions = await deadline(
    client.callTool({ name: "macos_permissions", arguments: {} }),
    15000,
    "native permissions",
  );
  assert.notEqual(permissions.isError, true);
  const payload =
    permissions.structuredContent ??
    JSON.parse(
      permissions.content.find((item) => item.type === "text")?.text ?? "{}",
    );
  const envelope = object(payload);
  assert.equal(envelope.ok, true);
  const data = object(envelope.data);
  assert.equal(data.runtime, "independent-swift");
  assert.equal(
    data.accessibility,
    true,
    "Legacy Accessibility grant is unavailable",
  );
  assert.equal(
    data.screenRecording,
    true,
    "Legacy Screen Recording grant is unavailable",
  );
  assert.equal(await realpath(String(data.bundlePath)), await realpath(app));
  assert.ok(
    typeof data.pid === "number" &&
      Number.isSafeInteger(data.pid) &&
      data.pid > 0,
  );
  const native = await usage(probe.binary, data.pid);
  assert.equal(
    await realpath(native.executable),
    await realpath(resolve(app, "Contents/MacOS/macos-computer-use-worker")),
  );
  worker = native;
  report.mcp = {
    command: [node, resolve(runtime, "dist/server.js")],
    pid: mcpPid,
    owner: mcpOwner,
    server,
    toolNames: listed.tools.map((tool) => tool.name),
    nativeOwner: native,
    permissions: {
      accessibility: data.accessibility,
      screenRecording: data.screenRecording,
    },
  };
  checks.push({
    name: "real_initialize_list_and_native_owner",
    outcome: "passed",
  });
  assert.equal(stderrOverflow, false, "MCP stderr exceeded evidence bound");
  bodyPassed = true;
} catch (error) {
  errors.push(String(error));
} finally {
  const cleanup: Record<string, unknown> = { shutdownAttempts: 0 };
  try {
    mcpPid ??= transport?.pid ?? undefined;
    if (client) await deadline(client.close(), 10000, "MCP close");
    if (mcpPid)
      assert.equal(await gone(mcpPid), true, "MCP process remained alive");
    cleanup.mcpExited = true;
  } catch (error) {
    errors.push(`MCP cleanup: ${String(error)}`);
    await transport
      ?.close()
      .catch((failure) => errors.push(`transport cleanup: ${String(failure)}`));
  }
  try {
    // Initialization or tool decoding can fail after starting a worker. Reobserve its private
    // socket and verify the executable before considering any cleanup signal.
    if (!worker && probe && transport) {
      const observation = await rawLegacy(socket, "permissions").catch(
        () => undefined,
      );
      if (typeof observation?.pid === "number") {
        const recovered = await usage(probe.binary, observation.pid);
        assert.equal(
          await realpath(recovered.executable),
          await realpath(
            resolve(
              runtime,
              "build/macOS Computer Use Worker.app/Contents/MacOS/macos-computer-use-worker",
            ),
          ),
        );
        worker = recovered;
        cleanup.recoveredOwner = recovered;
      }
    }
    if (worker && probe) {
      const observed = await usage(probe.binary, worker.pid).catch(
        () => undefined,
      );
      if (observed) {
        assert.equal(
          observed.processStart,
          worker.processStart,
          "Worker PID was reused",
        );
        assert.equal(observed.executable, worker.executable);
        cleanup.shutdownAttempts = 1;
        try {
          cleanup.reply = await rawLegacy(socket, "shutdown_if_idle");
        } catch (error) {
          cleanup.replyError = String(error);
        }
      }
      cleanup.workerExited = await gone(worker.pid);
      if (!cleanup.workerExited) {
        const stillOwned = await usage(probe.binary, worker.pid);
        assert.equal(stillOwned.processStart, worker.processStart);
        assert.equal(stillOwned.executable, worker.executable);
        process.kill(worker.pid, "SIGTERM");
        cleanup.emergencyTermination = true;
        cleanup.workerExited = await gone(worker.pid);
        errors.push(
          "Graceful worker cleanup failed and required termination of the verified test owner",
        );
      }
      assert.equal(
        cleanup.workerExited,
        true,
        "Owned legacy worker remained alive",
      );
    }
  } catch (error) {
    errors.push(`worker cleanup: ${String(error)}`);
  }
  try {
    assert.equal(
      (await verifyFrozenBaseline(baseline)).manifestDigest.sha256,
      expectedManifest,
    );
    cleanup.originalUnchanged = true;
  } catch (error) {
    errors.push(`original integrity: ${String(error)}`);
  }
  if (stderrOverflow) errors.push("MCP stderr exceeded evidence bound");
  await writeFile(resolve(artifact, "mcp-stderr.log"), stderr);
  report.cleanup = cleanup;
  if (bodyPassed && errors.length === 0) {
    try {
      await rm(runtime, { recursive: true, force: true });
      await rm(privateSocket, { recursive: true, force: true });
      cleanup.disposableCopiesRemoved = true;
      report.outcome = "passed";
    } catch (error) {
      errors.push(`disposable copy cleanup: ${String(error)}`);
    }
  }
  await json(resolve(artifact, "result.json"), report);
  console.log(`legacy baseline verification ${report.outcome}: ${artifact}`);
  process.exitCode = report.outcome === "passed" ? 0 : 1;
}
