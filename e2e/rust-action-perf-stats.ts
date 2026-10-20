// Nearest-rank timing statistics and observed native-fixture coverage for benchmark artifacts.
import type {
  PerfResult,
  PerfSample,
  ScenarioName,
  Stats,
} from "./rust-action-perf-gate.js";

export const numeric = (value: number | null): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
export const rounded = (n: number) => Math.round(n * 10) / 10;

export function stats(values: (number | null)[]): Stats | null {
  const valid = values.filter(numeric).sort((a, b) => a - b);
  if (valid.length === 0) return null;
  const first = valid[0];
  if (first === undefined) return null;
  return {
    n: valid.length,
    p50: rounded(valid[Math.ceil(0.5 * valid.length) - 1] ?? first),
    p95: rounded(valid[Math.ceil(0.95 * valid.length) - 1] ?? first),
    max: rounded(valid.at(-1) ?? first),
  };
}

export function summarize(
  samples: PerfSample[],
  scenarios: readonly ScenarioName[],
): PerfResult["summary"] {
  return Object.fromEntries(
    scenarios.map((scenario) => {
      const measured = samples.filter(
        (sample) => sample.scenario === scenario && !sample.warmup,
      );
      const valid = measured.filter((sample) => sample.ok);
      const actualMeasured = valid.filter(
        (sample) => sample.fixture.hungCompleted === 1,
      ).length;
      const safeCapMeasured = valid.filter(
        (sample) =>
          sample.fixture.hungCompleted === 0 &&
          sample.fixture.readPasses === 1 &&
          sample.fixture.hungReads === 0,
      ).length;
      const earlyAuthorityMeasured = valid.filter(
        (sample) =>
          sample.fixture.hungCompleted === 0 &&
          sample.fixture.readPasses === 0 &&
          sample.fixture.hungReads === 0,
      ).length;
      return [
        scenario,
        {
          wallMs: stats(measured.map((sample) => sample.wallMs)),
          dispatchMs: stats(measured.map((sample) => sample.dispatchMs)),
          settleMs: stats(measured.map((sample) => sample.settleMs)),
          ...(scenario === "hung-later"
            ? {
                faultCoverage: {
                  actualMeasured,
                  safeCapMeasured,
                  earlyAuthorityMeasured,
                  otherMeasured:
                    valid.length -
                    actualMeasured -
                    safeCapMeasured -
                    earlyAuthorityMeasured,
                },
              }
            : {}),
        },
      ];
    }),
  ) as PerfResult["summary"];
}
