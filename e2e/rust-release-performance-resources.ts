// Reuses the existing public-SDK rusage probe; profilers are runner work, never product PIDs.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import {
  command,
  digest,
  type Idle,
  json,
  object,
  protocol,
  type Role,
  type Usage,
  vmIdentity,
} from "./rust-release-performance-model.js";
import { signForTests } from "./sign.js";

export async function processProbe(root: string, directory: string) {
  await vmIdentity();
  const source = resolve(root, "e2e/CapturePerfProbe.swift"),
    binary = resolve(directory, "process-probe");
  const result = await command(
    "xcrun",
    ["swiftc", "-swift-version", "5", "-O", source, "-o", binary],
    { cwd: root, timeout: 120000 },
  );
  await writeFile(
    resolve(directory, "process-probe.build.log"),
    result.stdout + result.stderr,
    { mode: 0o600 },
  );
  signForTests(binary);
  return {
    binary,
    source: await digest(source),
    product: await digest(binary),
    api: "proc_pid_rusage(RUSAGE_INFO_V4)",
    attribution: "runner fixture, excluded from product topology",
  };
}
export async function usage(probe: string, pid: number): Promise<Usage> {
  const value = JSON.parse(
    (await command(probe, [String(pid)])).stdout,
  ) as Usage;
  assert.equal(value.pid, pid);
  assert.match(value.processStart, /^[1-9][0-9]*$/);
  assert.ok(value.executable);
  for (const key of [
    "residentBytes",
    "footprintBytes",
    "lifetimeMaxFootprintBytes",
    "packageIdleWakeups",
    "interruptWakeups",
    "userTimeNs",
    "systemTimeNs",
  ] as const)
    assert.ok(
      Number.isSafeInteger(value[key]) && value[key] >= 0,
      `Invalid rusage ${key}`,
    );
  assert.ok(value.footprintBytes > 0);
  return value;
}
export type ProcessRow = {
  pid: number;
  ppid: number;
  executable: string;
  role: string;
};
export async function topology(input: {
  probe: string;
  app: string;
  appPid: number;
  clientPids: number[];
  extraPids?: number[];
  allowedRuntimeRoots: string[];
}) {
  const listing = (await command("/bin/ps", ["-axo", "pid=,ppid=,command="]))
    .stdout;
  const rows = listing.split("\n").flatMap((line) => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    return match
      ? [{ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] }]
      : [];
  });
  const roots = new Set([
    input.appPid,
    ...input.clientPids,
    ...(input.extraPids ?? []),
  ]);
  const owned = new Set(roots);
  for (let changed = true; changed; ) {
    changed = false;
    for (const row of rows)
      if (owned.has(row.ppid) && !owned.has(row.pid)) {
        owned.add(row.pid);
        changed = true;
      }
  }
  const unexpected = rows
    .filter(
      (row) =>
        !owned.has(row.pid) &&
        input.allowedRuntimeRoots.some(
          (root) =>
            row.command.startsWith(`${root}/`) ||
            (/^(?:[^\s]*\/)?(?:node|bun)\s/.test(row.command) &&
              row.command.includes(`${root}/dist/`)),
        ),
    )
    .map((row) => ({
      pid: row.pid,
      ppid: row.ppid,
      reason: "another product process overlaps this lane",
    }));
  const processes: ProcessRow[] = [];
  for (const row of rows.filter((row) => owned.has(row.pid))) {
    const actual = await usage(input.probe, row.pid);
    processes.push({
      pid: row.pid,
      ppid: row.ppid,
      executable: actual.executable,
      role:
        row.pid === input.appPid
          ? "shared_app"
          : input.clientPids.includes(row.pid)
            ? "client_mcp"
            : input.extraPids?.includes(row.pid)
              ? "gateway_owned"
              : "product_child",
    });
  }
  assert.equal(
    await realpath(
      processes.find((row) => row.pid === input.appPid)?.executable ?? "",
    ),
    await realpath(
      resolve(input.app, "Contents/MacOS/macos-computer-use-worker"),
    ),
    "Resource owner is not the selected signed app",
  );
  return {
    processes,
    unexpected,
    total: processes.length,
    sharedApps: processes.filter((row) => row.role === "shared_app").length,
    perClientMcp: input.clientPids.map((pid) => ({
      pid,
      pids: processes
        .filter(
          (row) =>
            row.pid === pid ||
            (row.pid !== input.appPid &&
              !descendsFrom(row.pid, input.appPid, processes) &&
              descendsFrom(row.pid, pid, processes)),
        )
        .map((row) => row.pid),
      processes: processes.filter(
        (row) =>
          row.pid === pid ||
          (row.pid !== input.appPid &&
            !descendsFrom(row.pid, input.appPid, processes) &&
            descendsFrom(row.pid, pid, processes)),
      ).length,
    })),
    nodeOrBun: processes.filter((row) =>
      /^(?:node|bun)(?:[-.]|$)/.test(basename(row.executable)),
    ),
    excluded: {
      runnerPid: process.pid,
      externalServices:
        "WindowServer, ScreenCaptureKit and OS services are not billed to product",
    },
  };
}
function descendsFrom(pid: number, ancestor: number, rows: ProcessRow[]) {
  const visited = new Set<number>();
  while (pid && !visited.has(pid)) {
    visited.add(pid);
    const row = rows.find((row) => row.pid === pid);
    if (!row) return false;
    if (row.ppid === ancestor) return true;
    pid = row.ppid;
  }
  return false;
}
export async function idle(input: {
  probe: string;
  pids: number[];
  role: Role;
  round: number;
  directory: string;
}) {
  const samples: Idle[] = [];
  for (let index = 0; index < protocol.idleWindows; index++) {
    const before = await Promise.all(
      input.pids.map((pid) => usage(input.probe, pid)),
    );
    const started = performance.now();
    await Bun.sleep(protocol.idleWindowMs);
    const after = await Promise.all(
      input.pids.map((pid) => usage(input.probe, pid)),
    );
    const wallMs = performance.now() - started;
    let cpu = 0,
      pkg = 0,
      interrupt = 0;
    const processes = before.map((first, i) => {
      const last = after[i];
      assert.equal(
        last.processStart,
        first.processStart,
        "PID reused during idle sampling",
      );
      assert.equal(last.executable, first.executable);
      for (const key of [
        "userTimeNs",
        "systemTimeNs",
        "packageIdleWakeups",
        "interruptWakeups",
      ] as const)
        assert.ok(
          last[key] >= first[key],
          `Resource counter regressed: ${key}`,
        );
      cpu +=
        last.userTimeNs +
        last.systemTimeNs -
        first.userTimeNs -
        first.systemTimeNs;
      pkg += last.packageIdleWakeups - first.packageIdleWakeups;
      interrupt += last.interruptWakeups - first.interruptWakeups;
      return { before: first, after: last };
    });
    samples.push({
      role: input.role,
      round: input.round,
      index,
      wallMs,
      cpuPercent: (cpu / (wallMs * 1e6)) * 100,
      packageWakeupsPerSecond: pkg / (wallMs / 1000),
      interruptWakeupsPerSecond: interrupt / (wallMs / 1000),
      footprintBytes: after.reduce((sum, row) => sum + row.footprintBytes, 0),
      processes,
    });
    await json(resolve(input.directory, "idle.json"), samples);
  }
  return samples;
}
type Category = {
  path: string;
  label: string;
  counters: Record<string, number>;
};
function categories(
  value: unknown,
  path: string[] = [],
  out: Category[] = [],
): Category[] {
  if (path.length > 30) return out;
  if (Array.isArray(value)) {
    value.forEach((child, index) => {
      categories(child, [...path, String(index)], out);
    });
    return out;
  }
  const record = object(value);
  const named = [record.name, record.category, record.type].find(
    (item) =>
      typeof item === "string" &&
      /malloc|allocat|metal|iosurface|iokit|coreanimation|graphics/i.test(item),
  );
  const key = path.at(-1) ?? "";
  const label =
    typeof named === "string"
      ? named
      : /malloc|allocat|metal|iosurface|iokit|coreanimation|graphics/i.test(key)
        ? key
        : undefined;
  if (label) {
    const counters = Object.fromEntries(
      Object.entries(record).filter(
        (entry): entry is [string, number] =>
          typeof entry[1] === "number" && Number.isFinite(entry[1]),
      ),
    );
    if (Object.keys(counters).length)
      out.push({ path: path.join("."), label, counters });
  }
  for (const [key, child] of Object.entries(record)) {
    if (
      typeof child === "number" &&
      Number.isFinite(child) &&
      /malloc|allocat|metal|iosurface|iokit|coreanimation|graphics/i.test(key)
    )
      out.push({
        path: [...path, key].join("."),
        label: key,
        counters: { reportedValue: child },
      });
    else if (child && typeof child === "object")
      categories(child, [...path, key], out);
  }
  return out;
}
export async function attribution(pid: number, directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const files: Record<string, unknown> = {};
  let footprint: unknown;
  const errors: Record<string, string> = {};
  for (const [name, file, args] of [
    [
      "footprint",
      "/usr/bin/footprint",
      [
        "-p",
        String(pid),
        "-j",
        resolve(directory, "footprint.json"),
        "-f",
        "bytes",
      ],
    ],
    ["vmmap", "/usr/bin/vmmap", ["-summary", String(pid)]],
    [
      "sample",
      "/usr/bin/sample",
      [String(pid), "1", "1", "-file", resolve(directory, "sample.txt")],
    ],
  ] as const) {
    try {
      const privileged =
        process.env.MACOS_COMPUTER_USE_PERF_PROFILER_SUDO === "1";
      const output = await command(
        privileged ? "/usr/bin/sudo" : file,
        privileged ? ["-n", file, ...args] : [...args],
        {
          timeout: 30000,
          maxBuffer: 8 * 1024 * 1024,
        },
      );
      const log = resolve(directory, `${name}.log`);
      await writeFile(log, output.stdout + output.stderr, { mode: 0o600 });
      files[name] = { path: log, ...(await digest(log)) };
    } catch (error) {
      errors[name] = String(error);
    }
  }
  if (existsSync(resolve(directory, "footprint.json"))) {
    try {
      footprint = JSON.parse(
        await readFile(resolve(directory, "footprint.json"), "utf8"),
      );
    } catch (error) {
      errors.footprint = String(error);
    }
  }
  const rows = categories(footprint);
  const sample = await readFile(resolve(directory, "sample.txt"), "utf8").catch(
    () => "",
  );
  const summary = await readFile(resolve(directory, "vmmap.log"), "utf8").catch(
    () => "",
  );
  const allocator = rows.filter((row) => /malloc|allocat/i.test(row.label));
  const graphics = rows.filter((row) =>
    /metal|iosurface|iokit|coreanimation|graphics/i.test(row.label),
  );
  return {
    pid,
    files,
    errors,
    allocator,
    graphics,
    categoryUnits:
      "footprint -f bytes; counter field names retained, counts never summed into footprint",
    allocatorVmmapLines: summary
      .split("\n")
      .filter((line) => /MALLOC|VM_ALLOCATE/.test(line)),
    graphicsVmmapLines: summary
      .split("\n")
      .filter((line) => /Metal|IOSurface|IOKit|CoreAnimation|GPU/i.test(line)),
    displayLinkStackLines: sample
      .split("\n")
      .filter((line) => /CVDisplayLink|display_link|DisplayLink/.test(line)),
    complete:
      Object.keys(errors).length === 0 &&
      allocator.length > 0 &&
      graphics.length > 0,
    physicalAccounting:
      "Use rusage physical footprint; these allocator/graphics rows overlap and are not added again",
    unreportedGraphics:
      graphics.length === 0
        ? "No explicit graphics category was reported; this is not proof of zero graphics residency"
        : undefined,
  };
}
