import { NativeError, NativeWorker } from "./native.js";

/**
 * Browser clipboard requests run inside the signed Desktop Use Worker (its `clipboard` method),
 * so macOS attributes pasteboard access to the worker instead of whichever host spawned this
 * process. A dedicated connection keeps a timed-out request from disturbing other requests.
 */
let worker: NativeWorker | undefined;
const backstopMs = 10000;

export async function systemClipboard(
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const payload = JSON.stringify(input);
  if (Buffer.byteLength(payload) > 24 * 1024 * 1024)
    throw new Error("Clipboard request exceeds 24 MiB");
  worker ??= new NativeWorker();
  const connection = worker;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Closing the connection settles the pending request; the next call reconnects.
      if (worker === connection) worker = undefined;
      connection.close();
      reject(
        new Error(
          "clipboard_timeout: Clipboard request timed out; a write may have completed. Read before retrying.",
        ),
      );
    }, backstopMs);
  });
  try {
    const result = await Promise.race([
      connection.request("clipboard", input),
      timeout,
    ]);
    const { identity: _identity, ...rest } = result;
    return rest;
  } catch (error) {
    if (error instanceof NativeError)
      throw new Error(`${error.code}: ${error.message}`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
