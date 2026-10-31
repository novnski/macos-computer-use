import type { Client } from "@modelcontextprotocol/client";
import { queryWorker } from "../src/native.js";
import type { CallResult } from "./structured-actions.js";
export async function scenario23(suiteContext: {
  appsViewOpenedAt: typeof import("./structured-actions.js").appsViewOpenedAt;
  socketB: typeof import("./structured-actions.js").socketB;
  sleep: typeof import("./structured-actions.js").sleep;
  b: {
    client: Client;
    call: (
      tool: string,
      args?: Record<string, unknown>,
      signal?: AbortSignal,
    ) => Promise<CallResult>;
    name: string;
  };
  check: typeof import("./structured-actions.js").check;
  roles: typeof import("./structured-actions.js").roles;
  scripted: typeof import("./structured-actions.js").scripted;
  scriptValue: typeof import("./structured-actions.js").scriptValue;
  consentPrompts: typeof import("./structured-actions.js").consentPrompts;
  workerPidB: typeof import("./structured-actions.js").workerPidB;
}) {
  const {
    socketB,
    sleep,
    b,
    check,
    roles,
    scripted,
    scriptValue,
    consentPrompts,
  } = suiteContext;

  suiteContext.appsViewOpenedAt = Date.now() - 1000;
  await queryWorker("consent_open_apps", socketB);
  await sleep(300);
  const status = await b.call("macos_consent");
  check(
    "the host owns structured-action approval",
    status.data.approvalAuthority === "harness" &&
      (status.data.settings as { enforced?: boolean })?.enforced === false,
    status.data,
  );
  for (const app of [roles.finance, roles.devtools, scripted]) {
    const result = await b.call("macos_script", {
      app: app.id,
      script: "return 3",
    });
    check(
      app.name + ": no category or tier blocks a script",
      scriptValue(result) === 3,
      result.data.result ?? result.error,
    );
  }
  check(
    "no approval prompt was opened",
    consentPrompts(suiteContext.workerPidB).length === 0,
  );
}
