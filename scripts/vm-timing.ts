export const vmPhases: { name: string; wallMs: number; outcome: string }[] = [];
function record(name: string, start: number, outcome: string) {
  const row = { name, wallMs: Math.round(performance.now() - start), outcome };
  vmPhases.push(row);
  console.log(JSON.stringify({ phase: "vm-phase", ...row }));
}
export function timedSync<T>(name: string, body: () => T): T {
  const start = performance.now();
  try {
    const value = body();
    record(name, start, "passed");
    return value;
  } catch (error) {
    record(name, start, "failed");
    throw error;
  }
}
export async function timed<T>(
  name: string,
  body: () => Promise<T>,
): Promise<T> {
  const start = performance.now();
  try {
    const value = await body();
    record(name, start, "passed");
    return value;
  } catch (error) {
    record(name, start, "failed");
    throw error;
  }
}
