// Exact per-case readback remains private; the public artifact carries only its digest.
import { appendFile } from "node:fs/promises";

export function privateCheck<T>(
  check: (name: string, body: () => Promise<void>) => Promise<void>,
  read: () => Promise<T>,
  path: string,
) {
  return (name: string, body: () => Promise<void>) =>
    check(name, async () => {
      await body();
      await appendFile(
        path,
        `${JSON.stringify({ name, state: await read() })}\n`,
        { mode: 0o600 },
      );
    });
}
