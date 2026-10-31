export const bundleId =
  "dev.novnski.macos-computer-use.fixture.rust-action-perf";
export type FixtureState = {
  pid: number;
  active: boolean;
  mode: string;
  commandSerial: number;
  generation: number;
  visibleGeneration: number;
  events: string[];
  successorReads: number;
  readPasses: number;
  hungReads: number;
  hungCompleted: number;
  hungDurationMs: number;
};
export type Observation = {
  observationId: string;
  elements: { identifier?: string; value?: string; text?: string }[];
};
export type Action = {
  dispatched?: boolean;
  requiresObservation?: boolean;
  observationId?: string;
  postReadError?: string | null;
  elapsedMs?: number;
  elements?: Observation["elements"];
  effect?: { kind?: string; settled?: boolean; settleMs?: number };
};
export const validTiming = (value: number | null) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
