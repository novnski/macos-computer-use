import type { Client } from "@modelcontextprotocol/client";
import { inventorySessionOwnershipUncertain } from "./inventory-engine-wire.js";

type Phase = "workspace" | "pid" | "bundle";
type Check = { name: string; passed: boolean; detail?: unknown };
type EngineRead = (
  pid: number,
  bundle: string,
  holdMs?: number,
  phase?: Phase,
) => Promise<{ ok: boolean; error?: unknown }>;

export async function inventoryExceptionEvidence(
  client: Client,
  engineRead: EngineRead,
  pid: number,
  bundle: string,
): Promise<Check[]> {
  const checks: Check[] = [];
  for (const phase of ["workspace", "pid", "bundle"] as const) {
    const name = `${phase} AppKit exception is contained and worker remains responsive`;
    try {
      const raised = await engineRead(pid, bundle, 0, phase);
      const readback = await client.callTool({
        name: "js",
        arguments: {
          code: 'await cua.getState({emit:false}); nodeRepl.write("INVENTORY_BOUNDARY_ALIVE");',
        },
      });
      const alive = readback.content.some(
        (item) =>
          item.type === "text" &&
          item.text.includes("INVENTORY_BOUNDARY_ALIVE"),
      );
      checks.push({
        name,
        passed:
          !raised.ok &&
          (JSON.stringify(raised.error) ?? "").includes("native_exception") &&
          !readback.isError &&
          alive,
        detail: { raised, alive },
      });
    } catch (error) {
      if (inventorySessionOwnershipUncertain(error)) throw error;
      checks.push({ name, passed: false, detail: String(error) });
    }
  }
  return checks;
}

export async function inventoryMalformedStateEvidence(
  client: Client,
): Promise<{ passed: boolean; detail: unknown }> {
  const code = `{ let stateOK=false, runningOnly=false, listRefused=false;
    try { const s=await cua.getState({includeBackground:true,emit:false}); stateOK=Array.isArray(s.apps); runningOnly=stateOK&&s.apps.every(a=>a.isRunning===true); } catch {}
    try { await cua.listApps({emit:false}); } catch { listRefused=true; }
    nodeRepl.write("INVENTORY_INVALID_PROOF:"+JSON.stringify({stateOK,runningOnly,listRefused})); }`;
  const readback = await client.callTool({ name: "js", arguments: { code } });
  const text = readback.content
    .map((item) => (item.type === "text" ? item.text : ""))
    .join("\n");
  const marker = text.match(/INVENTORY_INVALID_PROOF:(\{[^\n]*\})/);
  const proof = marker
    ? (JSON.parse(marker[1]) as {
        stateOK?: boolean;
        runningOnly?: boolean;
        listRefused?: boolean;
      })
    : undefined;
  return {
    passed:
      !readback.isError &&
      proof?.stateOK === true &&
      proof.runningOnly === true &&
      proof.listRefused === true,
    detail: proof ?? text.slice(0, 1000),
  };
}
