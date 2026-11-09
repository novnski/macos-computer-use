import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, resolve } from "node:path";

function readCommand(command: string, args: string[]) {
  return execFileSync(command, args, {
    encoding: "utf8",
    timeout: 4000,
    maxBuffer: 128 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function readGuestIdentity(appKitScreenCount: number) {
  const macOSVersion = readCommand("/usr/bin/sw_vers", ["-productVersion"]);
  const macOSBuild = readCommand("/usr/bin/sw_vers", ["-buildVersion"]);
  const architecture = readCommand("/usr/bin/uname", ["-m"]);
  assert.ok(
    macOSVersion && macOSBuild && architecture,
    "guest identity readback",
  );
  return {
    macOSVersion,
    macOSBuild,
    architecture,
    appKitScreenCount,
    screenCountSource: "fixture NSScreen.screens",
  };
}

export function readChromeIdentity(
  appBundle: string,
  browserPid: number,
  live: { product: string; revision: string },
) {
  assert.ok(Number.isSafeInteger(browserPid) && browserPid > 0, "browser PID");
  const bundlePath = realpathSync(appBundle);
  const plist = resolve(bundlePath, "Contents/Info.plist");
  const field = (name: string) =>
    readCommand("/usr/bin/plutil", ["-extract", name, "raw", "-o", "-", plist]);
  const executableName = field("CFBundleExecutable");
  assert.ok(
    executableName &&
      basename(executableName) === executableName &&
      executableName !== "." &&
      executableName !== "..",
    "bundled executable name",
  );
  const executable = realpathSync(
    resolve(bundlePath, "Contents/MacOS", executableName),
  );
  const bundledVersion = field("CFBundleShortVersionString");
  const bundleBuild = field("CFBundleVersion");
  const bundleIdentifier = field("CFBundleIdentifier");
  assert.equal(
    live.product,
    `Chrome/${bundledVersion}`,
    "CDP Chrome version matches bundle plist",
  );
  assert.ok(
    bundleBuild && bundleIdentifier && live.revision,
    "Chrome build identity",
  );
  const images = readCommand("/usr/sbin/lsof", [
    "-nP",
    "-a",
    "-p",
    String(browserPid),
    "-d",
    "txt",
    "-Fn",
  ]);
  assert.ok(
    images.split("\n").some((line) => line === `n${executable}`),
    "CDP browser PID maps the exact bundled executable",
  );
  return {
    browserPid,
    bundlePath,
    executable,
    bundleIdentifier,
    bundledVersion,
    bundleBuild,
    liveProduct: live.product,
    liveRevision: live.revision,
    executableSource: "lsof text images for CDP browser PID",
  };
}
