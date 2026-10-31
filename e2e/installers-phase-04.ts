export async function phase4(suiteContext: {
  deadline: number;
  reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>;
  received: Buffer<ArrayBuffer>;
  host: Bun.Subprocess<"pipe", "pipe", "pipe">;
  check: typeof import("./installers.js").check;
}) {
  const { deadline, reader, host, check } = suiteContext;

  while (Date.now() < deadline) {
    const chunk = await Promise.race([
      reader.read(),
      Bun.sleep(deadline - Date.now()).then(() => ({
        done: true,
        value: undefined,
      })),
    ]);
    if (chunk.value)
      suiteContext.received = Buffer.concat([
        suiteContext.received,
        Buffer.from(chunk.value),
      ]);
    if (
      chunk.done ||
      (suiteContext.received.length >= 4 &&
        suiteContext.received.length >=
          4 + suiteContext.received.readUInt32LE(0))
    )
      break;
  }
  const reply =
    suiteContext.received.length >= 4
      ? JSON.parse(
          suiteContext
            .received!.subarray(4, 4 + suiteContext.received.readUInt32LE(0))
            .toString(),
        )
      : undefined;
  await host.stdin.end();
  host.kill();
  check(
    "the registered launcher answers a native-messaging hello with ready",
    reply?.type === "ready",
    { reply },
  );
}
