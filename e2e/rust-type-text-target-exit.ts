// Relaunch the same bundle and pin the exit fault to a fresh observation of its new PID.
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import type { Client } from "@modelcontextprotocol/client";
import { type BackgroundApp, launchInBackground } from "./focus-guard.js";
import { rustObservation } from "./rust-observation-result.js";
import type { FixtureState, Observation, ToolReply } from "./rust-type-text.js";

type Context = {
  client: Client;
  bundleId: string;
  fixtureDirectory: string;
  fixtureState: string;
  exitMarker: string;
  check: (name: string, body: () => Promise<void>) => Promise<void>;
  command: (text: string) => Promise<FixtureState>;
  observe: () => Promise<Observation>;
  type: (
    observationId: string,
    text: string,
    options?: Record<string, unknown>,
  ) => Promise<ToolReply>;
  refusal: (reply: ToolReply, code: string) => Promise<void>;
  readState: () => Promise<FixtureState>;
  getFixture: () => BackgroundApp | undefined;
  setFixture: (value: BackgroundApp) => void;
};

function requireTrue(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label);
}

async function observeRestarted(
  client: Client,
  bundleId: string,
  pid: number,
): Promise<Observation> {
  const deadline = Date.now() + 12_000;
  let lastPid = 0;
  let lastElements = 0;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const reply = await client.callTool(
      {
        name: "mcu_rust_observe",
        arguments: { app: bundleId, limit: 300, max_depth: 12 },
      },
      { timeout: Math.max(1_000, Math.min(5_000, remaining)) },
    );
    if (reply.isError !== true) {
      const observation = rustObservation<Observation>(reply);
      lastPid = observation.app.pid;
      lastElements = observation.elements.length;
      if (
        observation.app.pid === pid &&
        observation.elements.some(
          (element) => element.description === "AppKit text view",
        )
      )
        return observation;
    }
    await Bun.sleep(50);
  }
  throw new Error(
    `restarted fixture not observed at pid ${pid}; last pid ${lastPid}, elements ${lastElements}`,
  );
}

export async function runTargetExitScenarios(h: Context) {
  const {
    client,
    bundleId,
    fixtureDirectory,
    fixtureState,
    exitMarker,
    check,
    command,
    observe,
    type,
    refusal,
    readState,
    getFixture,
    setFixture,
  } = h;
  await check("target_exit", async () => {
    const observation = await observe();
    const fixture = getFixture();
    fixture?.kill();
    await Promise.race([
      fixture?.exited ?? Promise.resolve(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("fixture did not exit")), 5_000),
      ),
    ]);
    await refusal(
      await type(observation.observationId, "AfterExit"),
      "application_not_found",
    );
  });

  await check("target_exit_during_dispatch", async () => {
    await rm(fixtureState, { force: true });
    const fixture = await launchInBackground(
      fixtureDirectory,
      [fixtureState, "main"],
      async () =>
        existsSync(fixtureState) ? (await readState()).pid : undefined,
    );
    setFixture(fixture);
    await command("focus follow");
    const observation = await observeRestarted(client, bundleId, fixture.pid);
    await command("selected-text-fault exit");
    await refusal(
      await type(observation.observationId, "ExitDuringDispatch", {
        text_route: "accessibility",
      }),
      "app_terminated",
    );
    await Promise.race([
      fixture.exited,
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error("dispatch exit did not finish")),
          5_000,
        ),
      ),
    ]);
    requireTrue(existsSync(exitMarker), "dispatch exit hook did not run");
  });
}
