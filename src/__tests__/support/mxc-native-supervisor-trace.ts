import { writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { vi } from "vitest";
import * as managed from "../../main/managed-child-processes.js";
import { MxcExtensionChannel } from "../../permissions/mxc-extension-channel.js";

/** Fixture-only receipt trace. Keep request contents, stream data and authentication material private. */
export function traceMxcNativeSupervisor(row: string) {
  const path = process.env.AVE_TEST_MXC_SUPERVISOR_TRACE;
  if (path === undefined) return;
  if (!isAbsolute(path)) throw new Error("AVE_TEST_MXC_SUPERVISOR_TRACE requires an absolute path");

  const started = performance.now();
  const events: { elapsedMs: number; phase: string; code?: string | number | null; signal?: string | null }[] = [];
  const mark = (phase: string, code?: string | number | null, signal?: string | null): void => {
    if (events.length < 128) events.push({ elapsedMs: Math.round(performance.now() - started), phase, code, signal });
  };
  const spawn = managed.spawnManaged;
  const spawned = vi.spyOn(managed, "spawnManaged").mockImplementation((...args) => {
    const child = spawn(...args);
    if (args[3]?.label === "extension-native-supervisor") {
      mark("supervisor-spawn");
      child.once("error", (error: NodeJS.ErrnoException) => mark("supervisor-process-error", error.code));
      child.once("exit", (code, signal) => mark("supervisor-exit", code, signal));
      child.once("close", (code, signal) => mark("supervisor-close", code, signal));
    }
    return child;
  });
  const send = MxcExtensionChannel.prototype.send;
  const sent = vi.spyOn(MxcExtensionChannel.prototype, "send").mockImplementation(function (this: MxcExtensionChannel, frame, admit) {
    mark(`send:${frame.type}`);
    return send.call(this, frame, admit);
  });
  const frames = MxcExtensionChannel.prototype.frames;
  const received = vi.spyOn(MxcExtensionChannel.prototype, "frames").mockImplementation(async function* (this: MxcExtensionChannel) {
    for await (const frame of frames.call(this)) {
      mark(`receive:${frame.type}`, frame.type === "error" ? frame.code : undefined);
      yield frame;
    }
  });
  return {
    mark,
    finish() {
      received.mockRestore();
      sent.mockRestore();
      spawned.mockRestore();
      writeFileSync(path, JSON.stringify({ row, events }, null, 2), "utf8");
    },
  };
}
