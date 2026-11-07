// Blocked-site policy lifecycle for rust-blocked-sites: removal, malformed rules and recovery.
import assert from "node:assert/strict";
import { eventually } from "./rust-action-settle-helpers.js";
import { resultText } from "./rust-js-connection.js";

type CellResult = Parameters<typeof resultText>[0];
export type LifecycleContext = {
  at: (name: string, path?: string) => string;
  hitsFor: (name: string) => string[];
  run: (code: string) => Promise<CellResult & { isError?: unknown }>;
  cell: (code: string, error?: RegExp) => Promise<CellResult>;
  reset: () => Promise<unknown>;
  canaryOpens: (url: string) => Promise<boolean>;
  goAllowed: (name: string, id: number, url: string) => Promise<void>;
  mainId: number;
  lastCanary: string;
  sitesPolicy: (sites: string[]) => Promise<void>;
  writePolicy: (body: string) => Promise<void>;
  settle: () => Promise<void>;
  evidence: unknown[];
};

export async function policyLifecycleScenarios(context: LifecycleContext) {
  const {
    at,
    hitsFor,
    run,
    cell,
    reset,
    canaryOpens,
    goAllowed,
    mainId,
    lastCanary,
    sitesPolicy,
    writePolicy,
    settle,
    evidence,
  } = context;
  // Removal applies without a restart: the same host loads once the rule is gone.
  await sitesPolicy([]);
  await eventually(
    () => canaryOpens(at(lastCanary)),
    Boolean,
    "rule removal took effect",
  );
  await goAllowed("main", mainId, at("blocked.test", "/after-removal"));
  await goAllowed("main", mainId, at("home.test"));

  // A refused policy can end this client, so each step starts from a fresh session on a good policy.
  const recovers = async (url: string) => {
    await eventually(
      async () => {
        await reset();
        const result = await run(
          `var browser=await cua.getBrowser(); var canary=await browser.tabs.new({url:${JSON.stringify(url)}}); await canary.close();`,
        );
        return result.isError !== true;
      },
      Boolean,
      `session recovered at ${url}`,
    );
  };
  // Both malformed shapes refuse, on an otherwise allowed host, instead of allowing everything. The
  // poll host only observes the policy taking effect; the fresh host then proves nothing is sent.
  for (const [label, body] of [
    [
      "wrong-type",
      "<key>blockedSites</key><array><integer>7</integer></array>",
    ],
    [
      "unparsable",
      "<key>blockedSites</key><array><string>not a site</string></array>",
    ],
  ] as const) {
    await sitesPolicy([]);
    await recovers(at(`ready-${label}.test`));
    await writePolicy(body);
    await eventually(
      async () => !(await canaryOpens(at(`poll-${label}.test`))),
      Boolean,
      `${label} policy fails closed`,
    );
    const fresh = `malformed-${label}.test`;
    const refused = await cell(
      `await browser.tabs.new({url:${JSON.stringify(at(fresh))}});`,
      /browser_/,
    );
    await settle();
    assert.equal(hitsFor(fresh).length, 0, `${label} sent nothing`);
    assert.doesNotMatch(resultText(refused), /site_blocked_by_user/);
    evidence.push({ malformed: label, refusal: resultText(refused) });
  }
  // A corrected policy recovers on a fresh session.
  await sitesPolicy(["blocked.test"]);
  await recovers(at("recovered.test"));
  await cell(
    `await browser.tabs.new({url:${JSON.stringify(at("blocked.test", "/recovered"))}});`,
    /site_blocked_by_user/,
  );
  assert.equal(
    hitsFor("blocked.test").filter((row) => row.endsWith("/recovered")).length,
    0,
  );
}
