// Excludes stale AX publication from timed action samples. Each accepted observation token is
// paired with a fixture state read before and after it; the action timer starts only afterward.
import { rename, writeFile } from "node:fs/promises";
import { eventually } from "./rust-action-settle-helpers.js";

type FixtureState = {
  mode: string;
  generation: number;
  visibleGeneration: number;
  events: unknown[];
};
type Observation = {
  observationId: string;
  elements: {
    identifier?: string;
    text?: string;
    value?: string;
    title?: string;
    description?: string;
  }[];
};

export function returnedGeneration(
  elements: Observation["elements"] | undefined,
  generation: number,
): { label: string | null; matches: boolean | null } {
  const status = elements?.find(
    (element) => element.identifier === "rust.action-perf.generation",
  );
  const label = status?.text ?? status?.value ?? null;
  return {
    label,
    matches: label === null ? null : label === `Generation: ${generation}`,
  };
}

export async function setFixtureMode<
  State extends { mode: string; commandSerial: number },
>(
  readState: () => Promise<State>,
  statePath: string,
  mode: string,
): Promise<State> {
  const before = await readState();
  const commandPath = `${statePath}.cmd`;
  const pendingPath = `${commandPath}.pending`;
  await writeFile(pendingPath, `${mode}\n`);
  await rename(pendingPath, commandPath);
  return eventually(
    readState,
    (state) =>
      state.mode === mode && state.commandSerial > before.commandSerial,
    `fixture mode ${mode}`,
    8_000,
  );
}

export async function readyActionObservation<State extends FixtureState>(
  observe: () => Promise<Observation>,
  readState: () => Promise<State>,
  scenario: string,
  iteration: number,
): Promise<{ observationId: string; state: State }> {
  const ready = await eventually(
    async () => {
      const before = await readState();
      const observation = await observe();
      const after = await readState();
      const label = observation.elements.find(
        (element) => element.identifier === "rust.action-perf.generation",
      );
      const observedLabel =
        label?.text ||
        label?.value ||
        label?.title ||
        label?.description ||
        null;
      return {
        before,
        after,
        observationId: observation.observationId,
        observedLabel,
      };
    },
    ({ before, after, observationId, observedLabel }) =>
      before.mode === scenario &&
      after.mode === scenario &&
      before.generation === after.generation &&
      before.visibleGeneration === after.visibleGeneration &&
      before.events.length === 0 &&
      after.events.length === 0 &&
      typeof observationId === "string" &&
      observationId.length > 0 &&
      observedLabel === `Generation: ${after.visibleGeneration}`,
    `fixture AX generation readiness for ${scenario} #${iteration}`,
    5_000,
  );
  return { observationId: ready.observationId, state: ready.after };
}
