// Excludes stale AX publication from timed action samples. Each accepted observation token is
// paired with a fixture state read before and after it; the action timer starts only afterward.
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
      before.events.length === after.events.length &&
      typeof observationId === "string" &&
      observationId.length > 0 &&
      observedLabel === `Generation: ${after.visibleGeneration}`,
    `fixture AX generation readiness for ${scenario} #${iteration}`,
    5_000,
  );
  return { observationId: ready.observationId, state: ready.after };
}
