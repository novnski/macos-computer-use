import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

/** A separate public-API helper keeps background clipboard access independent of page focus. */
export function systemClipboard(
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const payload = JSON.stringify(input);
  if (Buffer.byteLength(payload) > 24 * 1024 * 1024)
    return Promise.reject(new Error("Clipboard request exceeds 24 MiB"));
  return new Promise((resolve, reject) => {
    const child = spawn(
      fileURLToPath(new URL("./clipboard-bridge", import.meta.url)),
      [],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    const chunks: Buffer[] = [];
    let size = 0,
      errorText = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(
        new Error(
          "Clipboard helper timed out; a write may have completed. Read before retrying.",
        ),
      );
    }, 5000);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 32 * 1024 * 1024) {
        child.kill("SIGKILL");
        reject(new Error("Clipboard response exceeds 32 MiB"));
      } else chunks.push(chunk);
    });
    child.stderr.on("data", (chunk) => {
      errorText = `${errorText}${chunk}`.slice(-1000);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.stdin.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      try {
        if (code !== 0)
          throw new Error(`Clipboard helper exited ${code}: ${errorText}`);
        const reply = JSON.parse(Buffer.concat(chunks).toString());
        if (!reply.ok) throw new Error(reply.error);
        resolve(reply.result);
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(payload);
  });
}
