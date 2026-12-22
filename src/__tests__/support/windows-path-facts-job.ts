import { existsSync } from "node:fs";
import { threadId } from "node:worker_threads";
import type { WindowsBootPathFactsProcess } from "../../shared/windows-boot-path-facts-job.js";

export interface GrantObservation {
  threadId: number;
  id: number;
  path: string;
  exists: boolean;
}

export function startWindowsBootPathFactsProcess(): WindowsBootPathFactsProcess {
  let stopped = false;
  return {
    handles: { input: 1, output: 2, process: 3, stopEvent: 4, ioEvent: 5 },
    terminate: () => { stopped = true; },
    exited: () => stopped,
    signalStop() {}, closeJob() {}, closeInput() {}, closeAfterExit() {}, close() {},
  };
}

// The worker reads the request ID from the wire and observes the file on each write.
export function windowsBootPathFactsPipe() {
  let reply = Buffer.from("AVBF1\r\n");
  return {
    read: () => reply,
    drained: () => undefined,
    write(bytes: Uint8Array) {
      const frame = Buffer.from(bytes);
      const id = frame.readUInt32LE(4);
      const [verb, path] = frame.subarray(8).toString("utf16le").split("\0");
      if (verb !== "--pin" || !path) throw new Error("Expected a pin request");
      const fact: GrantObservation = { threadId, id, path, exists: existsSync(path) };
      reply = Buffer.from(`${id.toString(16).padStart(8, "0")}0${JSON.stringify(fact)}\r\n`);
      return true;
    },
  };
}
