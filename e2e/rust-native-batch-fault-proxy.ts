// VM E2E fault proxy: forwards real engine calls, alters only the selected transport boundary.

import { randomUUID } from "node:crypto";
import {
  createConnection,
  createServer,
  type IpcNetConnectOpts,
  type Socket,
} from "node:net";

// Bun 1.3.8 refills its socket buffer on every read(), whatever size was asked for: a read(1) lets
// one more 8 KiB kernel read in. Measured against a plain AF_UNIX writer over 11 s: 100 ms ticks
// absorb 958 KB (a slow peer in name only), 1 s ticks absorb 164 KB, and adding the 1 KiB
// high-water mark below absorbs 106 KB. The trickle peer therefore accepts about 8 KiB per second,
// which still makes writer progress within each of the engine's one-second polls.
const TRICKLE_READ_INTERVAL_MS = 1000;
const TRICKLE_HIGH_WATER_BYTES = 1024;

export type FaultMode =
  | "coalesce"
  | "drop-terminal"
  | "hold-terminal"
  | "block-cancel"
  | "wrong-progress-id"
  | "trickle"
  | "observe"
  | "hold-action-terminal";

export async function batchFaultProxy(
  path: string,
  enginePath: string,
  mode: FaultMode,
) {
  const receipt = {
    mode,
    batchRequests: 0,
    actionRequests: 0,
    actionRequestIds: [] as string[],
    actionTerminalFrames: 0,
    heldActionTerminals: 0,
    releasedActionTerminals: 0,
    actionTerminalHeld: false,
    blockedCancelIds: [] as string[],
    requestedProgress: [] as boolean[],
    progressFrames: 0,
    terminalFrames: 0,
    droppedTerminals: 0,
    heldTerminals: 0,
    releasedBatchTerminals: 0,
    batchTerminalHeld: false,
    realCompletedTerminals: 0,
    coalescedWrites: 0,
    coalescedFrameCount: 0,
    coalescedClosedBeforeResume: 0,
    receiverPauses: 0,
    receiverResumes: 0,
    blockedCancels: 0,
    alteredProgressIds: 0,
    trickleStarts: 0,
    trickleReads: 0,
    trickleReleased: 0,
    trickleBytes: 0,
    sawTerminalPrefix: false,
    completeTerminalAfterTrickle: false,
    batchPeerClosedBeforeTerminal: 0,
    invalidFrames: 0,
  };
  const sockets = new Set<Socket>();
  let receiverPid: number | undefined;
  let paused = false;
  let resumeTimer: ReturnType<typeof setTimeout> | undefined;
  let trickleTimer: ReturnType<typeof setInterval> | undefined;
  let trickleDeadline: ReturnType<typeof setTimeout> | undefined;
  let terminalHold: ReturnType<typeof setTimeout> | undefined;
  let releaseAction: (() => void) | undefined;
  let releaseBatch: (() => Promise<void>) | undefined;
  const clearTrickle = () => {
    if (trickleTimer) clearInterval(trickleTimer);
    if (trickleDeadline) clearTimeout(trickleDeadline);
    if (terminalHold) clearTimeout(terminalHold);
    trickleTimer = undefined;
    trickleDeadline = undefined;
    terminalHold = undefined;
  };
  const resume = () => {
    if (resumeTimer) clearTimeout(resumeTimer);
    resumeTimer = undefined;
    if (!paused || receiverPid === undefined) return;
    paused = false;
    try {
      process.kill(receiverPid, "SIGCONT");
      receipt.receiverResumes++;
    } catch {}
  };
  const server = createServer((client) => {
    sockets.add(client);
    let request = Buffer.alloc(0),
      response = Buffer.alloc(0),
      held: Buffer[] = [];
    let upstream: Socket | undefined,
      parsed = false,
      batch = false,
      terminal = false;
    let trickling = false,
      trickleReleased = false,
      terminalHeld = false,
      trickled: Buffer[] = [];
    let peerClosed = false,
      coalescingClose = false,
      rawHeader = "";
    let requestId: string | undefined;
    const inspectRaw = (part: Buffer) => {
      receipt.trickleBytes += part.length;
      for (const byte of part) {
        if (byte === 10) {
          if (/"ok":(?:true|false)/.test(rawHeader))
            receipt.completeTerminalAfterTrickle = true;
          rawHeader = "";
        } else if (rawHeader.length < 160) {
          rawHeader += String.fromCharCode(byte);
          if (/"ok":(?:true|false)/.test(rawHeader))
            receipt.sawTerminalPrefix = true;
        }
      }
    };
    const fail = () => {
      receipt.invalidFrames++;
      client.destroy();
      upstream?.destroy();
    };
    // A cancel connection writes one frame and closes at once. A real socket keeps that frame
    // readable after the close, so forward it before dropping the upstream.
    let clientGone = false;
    let upstreamOpen = false;
    const dropUpstream = () => {
      clientGone = true;
      if (!upstream || upstreamOpen) upstream?.destroy();
    };
    client.on("error", () => upstream?.destroy());
    client.on("end", dropUpstream);
    client.on("close", () => {
      if (batch && coalescingClose && paused)
        receipt.coalescedClosedBeforeResume++;
      if (batch) resume();
      if (batch) clearTrickle();
      if (batch && terminalHeld && mode === "hold-terminal") {
        terminalHeld = false;
        receipt.batchTerminalHeld = false;
        releaseBatch = undefined;
      }
      if (batch && !terminal) receipt.batchPeerClosedBeforeTerminal++;
      dropUpstream();
      sockets.delete(client);
    });
    client.on("data", (chunk: Buffer) => {
      if (parsed) {
        upstream?.write(chunk);
        return;
      }
      request = Buffer.concat([request, chunk]);
      if (request.length > 32 * 1024 * 1024) {
        fail();
        return;
      }
      const end = request.indexOf(10);
      if (end < 0) return;
      let value: {
        op?: string;
        id?: string | { id: string };
        progress?: boolean;
        request?: { method?: string };
      };
      try {
        value = JSON.parse(request.subarray(0, end).toString("utf8"));
      } catch {
        fail();
        return;
      }
      const id = typeof value.id === "object" ? value.id.id : value.id;
      if (
        value.op === "cancel" &&
        (mode === "block-cancel" || mode === "hold-action-terminal")
      ) {
        receipt.blockedCancels++;
        if (id) receipt.blockedCancelIds.push(id);
        client.destroy();
        return;
      }
      parsed = true;
      batch = value.op === "call" && value.request?.method === "native_batch";
      requestId = id;
      const heldAction =
        mode === "hold-action-terminal" &&
        value.op === "call" &&
        value.request?.method === "action_contract";
      if (heldAction) {
        receipt.actionRequests++;
        if (requestId) receipt.actionRequestIds.push(requestId);
      }
      if (batch) {
        receipt.batchRequests++;
        receipt.requestedProgress.push(value.progress === true);
      }
      upstream =
        mode === "trickle"
          ? createConnection({
              path: enginePath,
              highWaterMark: TRICKLE_HIGH_WATER_BYTES,
            } as IpcNetConnectOpts)
          : createConnection(enginePath);
      sockets.add(upstream);
      upstream.on("error", () => client.destroy());
      upstream.on("close", () => {
        sockets.delete(upstream as Socket);
        peerClosed = true;
        if (!trickling && !terminalHeld && !coalescingClose) client.end();
      });
      upstream.on("connect", () => {
        upstreamOpen = true;
        upstream?.write(request);
        request = Buffer.alloc(0);
        if (clientGone) upstream?.end();
      });
      let pump = () => {};
      const processPart = (part: Buffer) => {
        if (trickleReleased) {
          inspectRaw(part);
          client.write(part);
          return;
        }
        if (!batch && !heldAction) {
          client.write(part);
          return;
        }
        response = Buffer.concat([response, part]);
        if (response.length > 32 * 1024 * 1024) {
          fail();
          return;
        }
        for (;;) {
          const newline = response.indexOf(10);
          if (newline < 0) return;
          const line = response.subarray(0, newline + 1);
          response = response.subarray(newline + 1);
          let frame: {
            id?: string;
            progress?: { index?: number };
            ok?: boolean;
            data?: { method?: string; data?: { status?: string } };
          };
          try {
            frame = JSON.parse(line.toString("utf8"));
          } catch {
            fail();
            return;
          }
          if (frame.id !== requestId) {
            fail();
            return;
          }
          if (frame.progress !== undefined) {
            if (heldAction) {
              fail();
              return;
            }
            receipt.progressFrames++;
            if (mode === "wrong-progress-id" && frame.progress.index === 1) {
              frame.id = randomUUID();
              receipt.alteredProgressIds++;
              client.write(`${JSON.stringify(frame)}\n`);
              continue;
            }
            if (
              mode === "trickle" &&
              (frame.progress.index ?? 0) >= 1 &&
              !trickling
            ) {
              client.write(line);
              trickling = true;
              receipt.trickleStarts++;
              if (response.length) {
                inspectRaw(response);
                trickled.push(response);
                response = Buffer.alloc(0);
              }
              trickleTimer = setInterval(() => {
                const part = upstream?.read(1) as Buffer | null;
                if (part?.length) {
                  inspectRaw(part);
                  trickled.push(part);
                  receipt.trickleReads += part.length;
                }
              }, TRICKLE_READ_INTERVAL_MS);
              trickleDeadline = setTimeout(() => {
                clearTrickle();
                trickling = false;
                trickleReleased = true;
                receipt.trickleReleased++;
                if (trickled.length) client.write(Buffer.concat(trickled));
                trickled = [];
                pump();
                if (peerClosed) client.end();
              }, 25000);
              return;
            }
            if (mode === "coalesce") held.push(line);
            else client.write(line);
            continue;
          }
          if (typeof frame.ok !== "boolean") {
            fail();
            return;
          }
          terminal = true;
          if (heldAction) {
            receipt.actionTerminalFrames++;
            receipt.heldActionTerminals++;
            receipt.actionTerminalHeld = true;
            terminalHeld = true;
            releaseAction = () => {
              if (!terminalHeld) return;
              terminalHeld = false;
              receipt.actionTerminalHeld = false;
              receipt.releasedActionTerminals++;
              releaseAction = undefined;
              if (terminalHold) clearTimeout(terminalHold);
              terminalHold = undefined;
              if (!client.destroyed) {
                client.write(line);
                client.end();
              }
            };
            // Failsafe only: the case must explicitly release after observing the timeout.
            terminalHold = setTimeout(() => releaseAction?.(), 25000);
            return;
          }
          receipt.terminalFrames++;
          if (
            frame.ok &&
            frame.data?.method === "native_batch" &&
            frame.data.data?.status === "completed"
          )
            receipt.realCompletedTerminals++;
          if (mode === "drop-terminal") {
            receipt.droppedTerminals++;
            client.destroy();
            upstream?.destroy();
            return;
          }
          if (mode === "hold-terminal") {
            receipt.heldTerminals++;
            receipt.batchTerminalHeld = true;
            terminalHeld = true;
            releaseBatch = async () => {
              if (!terminalHeld || client.destroyed)
                throw new Error("held batch terminal is unavailable");
              terminalHeld = false;
              receipt.batchTerminalHeld = false;
              receipt.releasedBatchTerminals++;
              releaseBatch = undefined;
              if (terminalHold) clearTimeout(terminalHold);
              terminalHold = undefined;
              await new Promise<void>((resolve, reject) =>
                client.write(line, (error) =>
                  error ? reject(error) : resolve(),
                ),
              );
              client.end();
            };
            terminalHold = setTimeout(() => {
              void releaseBatch?.().catch(() => {});
            }, 45000);
            return;
          }
          if (mode === "coalesce" && held.length) {
            held.push(line);
            receipt.coalescedWrites++;
            receipt.coalescedFrameCount += held.length;
            if (receiverPid === undefined) {
              fail();
              return;
            }
            try {
              process.kill(receiverPid, "SIGSTOP");
              paused = true;
              receipt.receiverPauses++;
            } catch {
              fail();
              return;
            }
            // Resume even if the peer stalls; stopping only the explicitly verified test child
            // lets one actual write queue the event and terminal before its reader runs.
            // Finish and close this real proxy socket before resuming the child. Its
            // kernel receive queue retains the genuine coalesced frames after peer close.
            coalescingClose = true;
            resumeTimer = setTimeout(resume, 1000);
            client.end(Buffer.concat(held), () => client.destroy());
            held = [];
          } else client.write(line);
        }
      };
      pump = () => {
        if (trickling) return;
        for (;;) {
          const part = upstream?.read() as Buffer | null;
          if (!part?.length) return;
          processPart(part);
          if (trickling) return;
        }
      };
      upstream.on("readable", pump);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  return {
    path,
    receipt,
    pauseReceiver(pid: number) {
      receiverPid = pid;
    },
    releaseHeldAction() {
      releaseAction?.();
    },
    async releaseHeldBatch() {
      if (!releaseBatch) throw new Error("no real batch terminal is held");
      await releaseBatch();
    },
    async close() {
      resume();
      clearTrickle();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
