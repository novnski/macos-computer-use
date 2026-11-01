import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
export const domain = "dev.novnski.macos-computer-use.worker.e2e";
export type Check = {
  name: string;
  ok: boolean;
  details?: unknown;
  at: string;
};
export const sleep = (ms: number) =>
  new Promise((done) => setTimeout(done, ms));
export const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
export const sdef = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE dictionary SYSTEM "file://localhost/System/Library/DTDs/sdef.dtd">
<dictionary title="Structured Fixture Terminology">
  <suite name="Standard Suite" code="????" description="Common classes.">
    <class name="application" code="capp" description="The application.">
      <cocoa class="NSApplication"/>
      <property name="name" code="pnam" type="text" access="r"/>
      <element type="window" access="r"><cocoa key="orderedWindows"/></element>
    </class>
    <class name="window" code="cwin" description="A window.">
      <cocoa class="NSWindow"/>
      <property name="name" code="pnam" type="text" access="r"><cocoa key="title"/></property>
    </class>
  </suite>
</dictionary>`;
export type Role = {
  id: string;
  name: string;
  extra?: string;
  scriptable?: boolean;
};
export const folderId = "11111111-1111-4111-8111-111111111111";
export const deleteDomain = () => {
  try {
    execFileSync("defaults", ["delete", domain], { stdio: "pipe" });
  } catch {}
};
export type CallResult = {
  ok: boolean;
  data: Record<string, unknown>;
  error?: { code: string; message: string; details?: Record<string, unknown> };
  texts: string[];
  ms: number;
};
export type AxItem = {
  role: string;
  identifier?: string;
  title?: string;
  value?: string;
};
export type AxWindow = { identifier: string; title: string; items: AxItem[] };
export const helperProcesses = () => {
  try {
    return execFileSync(
      "pgrep",
      [
        "-f",
        "macOS Computer Use Scripts.app/Contents/MacOS/macos-computer-use-scripts",
      ],
      { encoding: "utf8" },
    )
      .split("\n")
      .filter(Boolean)
      .map(Number);
  } catch {
    return [];
  }
};
export async function noHelpers(timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (helperProcesses().length === 0) return true;
    await sleep(100);
  }
  return helperProcesses().length === 0;
}
export const firstKey = (value: Record<string, unknown> | undefined) =>
  value ? Object.keys(value)[0] : undefined;
export const outputOf = (result: CallResult) =>
  result.data.output as Record<string, unknown> | undefined;
export const scriptValue = (result: CallResult) =>
  (result.data.result as { value?: unknown } | undefined)?.value;
export async function waitForPid(file: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(file) && Date.now() < deadline) await sleep(50);
  return existsSync(file) ? Number(readFileSync(file, "utf8").trim()) : 0;
}
export async function gone(pid: number, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pid > 0 && !alive(pid)) return true;
    await sleep(50);
  }
  return pid > 0 && !alive(pid);
}
