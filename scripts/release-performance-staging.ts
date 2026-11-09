// Host-only staging inputs. Runtime measurements execute later inside the one existing guest.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { verifyPrepared } from "../e2e/rust-release-performance-model.js";
import { fileDigest, verifyFrozenBaseline } from "./frozen-legacy-baseline.js";

export async function performanceStage(
  root: string,
  guestRoot: string,
  includePerformance: boolean,
) {
  const baseline = resolve(
    process.env.MACOS_COMPUTER_USE_LEGACY_BASELINE_ROOT ??
      process.env.MACOS_COMPUTER_USE_PERF_BASELINE_ROOT ??
      resolve(root, "build/rust-release-performance/baseline"),
  );
  if (
    process.env.MACOS_COMPUTER_USE_LEGACY_BASELINE_ROOT &&
    process.env.MACOS_COMPUTER_USE_PERF_BASELINE_ROOT
  ) {
    assert.equal(
      resolve(process.env.MACOS_COMPUTER_USE_LEGACY_BASELINE_ROOT),
      resolve(process.env.MACOS_COMPUTER_USE_PERF_BASELINE_ROOT),
      "Conflicting frozen baseline inputs",
    );
  }
  const verified = await verifyFrozenBaseline(baseline);
  if (process.env.MACOS_COMPUTER_USE_LEGACY_BASELINE_MANIFEST_SHA256) {
    assert.equal(
      verified.manifestDigest.sha256,
      process.env.MACOS_COMPUTER_USE_LEGACY_BASELINE_MANIFEST_SHA256,
      "Pinned baseline manifest changed",
    );
  }
  const target = `${guestRoot}/build/rust-release-performance`;
  const temporary = await mkdtemp(resolve(tmpdir(), "mcu-perf-stage-"));
  const copies = [{ from: `${verified.root}/`, to: `${target}/baseline/` }];
  const environment: Record<string, string> = {
    MACOS_COMPUTER_USE_LEGACY_BASELINE_ROOT: `${target}/baseline`,
    MACOS_COMPUTER_USE_LEGACY_BASELINE_MANIFEST_SHA256:
      verified.manifestDigest.sha256,
  };
  try {
    if (includePerformance) {
      const app = resolve(
        process.env.MACOS_COMPUTER_USE_PERF_CANDIDATE_APP ??
          resolve(root, "build/macOS Computer Use Worker.app"),
      );
      assert.equal(
        app,
        resolve(root, "build/macOS Computer Use Worker.app"),
        "Performance candidate must be the workflow's signed app",
      );
      const provenance = resolve(
        process.env.MACOS_COMPUTER_USE_PERF_PROVENANCE ??
          resolve(root, "build/rust-release-performance/provenance"),
      );
      await verifyPrepared(provenance, app, verified.manifestDigest.sha256);
      copies.push({ from: `${provenance}/`, to: `${target}/provenance/` });
      Object.assign(environment, {
        MACOS_COMPUTER_USE_PERF_BASELINE_ROOT: `${target}/baseline`,
        MACOS_COMPUTER_USE_PERF_CANDIDATE_APP: `${guestRoot}/build/macOS Computer Use Worker.app`,
        MACOS_COMPUTER_USE_PERF_PROVENANCE: `${target}/provenance`,
        MACOS_COMPUTER_USE_PERF_BASELINE_NODE:
          process.env.MACOS_COMPUTER_USE_PERF_BASELINE_NODE ?? "node",
      });
      const sudo = process.env.MACOS_COMPUTER_USE_PERF_PROFILER_SUDO;
      if (sudo !== undefined) {
        assert.ok(sudo === "0" || sudo === "1");
        environment.MACOS_COMPUTER_USE_PERF_PROFILER_SUDO = sudo;
      }
      for (const kind of ["BUILD", "REGRESSION"] as const) {
        const source = process.env[`MACOS_COMPUTER_USE_PERF_${kind}_RECEIPT`];
        if (!source) continue; // The runtime gate reports missing evidence as blocked.
        assert.ok(isAbsolute(source), "Receipt paths must be absolute");
        const receipt = JSON.parse(await readFile(source, "utf8"));
        const refs: { path: string; sha256: string }[] =
          kind === "BUILD"
            ? [
                ...(receipt.incremental ?? []).map(
                  (row: { log: { path: string; sha256: string } }) => row.log,
                ),
                ...(receipt.packaging?.log ? [receipt.packaging.log] : []),
                ...(receipt.releaseBuilds ?? []).map(
                  (row: { log: { path: string; sha256: string } }) => row.log,
                ),
              ]
            : (receipt.suites ?? []).map(
                (row: { artifact: { path: string; sha256: string } }) =>
                  row.artifact,
              );
        const local = resolve(temporary, kind.toLowerCase());
        await mkdir(local);
        for (const ref of refs) {
          assert.ok(
            ref &&
              typeof ref.path === "string" &&
              !isAbsolute(ref.path) &&
              !ref.path.split("/").includes(".."),
            "Receipt artifact must stay within its directory",
          );
          assert.notEqual(
            ref.path,
            "receipt.json",
            "Receipt artifact collides with staged receipt",
          );
          const input = resolve(dirname(source), ref.path);
          assert.equal(
            (await fileDigest(input)).sha256,
            ref.sha256,
            `Receipt artifact changed: ${ref.path}`,
          );
          const output = resolve(local, ref.path);
          await mkdir(dirname(output), { recursive: true });
          if (!existsSync(output))
            await cp(input, output, { dereference: true });
        }
        await writeFile(
          resolve(local, "receipt.json"),
          `${JSON.stringify(receipt, null, 2)}\n`,
        );
        copies.push({
          from: `${local}/`,
          to: `${target}/evidence/${kind.toLowerCase()}/`,
        });
        environment[`MACOS_COMPUTER_USE_PERF_${kind}_RECEIPT`] =
          `${target}/evidence/${kind.toLowerCase()}/receipt.json`;
      }
    }
    return {
      copies,
      environment,
      baseline: verified,
      cleanup: () => rm(temporary, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(temporary, { recursive: true, force: true });
    throw error;
  }
}
