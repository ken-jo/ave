import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { StringDecoder } from "node:string_decoder";
import { PassThrough } from "node:stream";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import * as scratch from "../../shared/ave-scratch.js";
import { MAX_TOOL_OUTPUT_PENDING_BYTES, MAX_TOOL_RESULT_ARTIFACT_BYTES, type ToolOutputArtifactInfo } from "../../shared/tool-output-artifact.js";
import { afterQueuedCallbacks, deferred } from "../../__tests__/support/deferred.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { ToolOutputArtifactStore } from "../../memory/tool-output-artifact-store.js";
import { MAX_OUTPUT_CHARS, _createOutputCollectorForTest, backgroundShellManager } from "../shell-tools.js";
import { createLiveOutputStream } from "../tool-output-progress.js";
import { resolveOemLabel, WindowsOutputDecoder } from "../windows-output-decoder.js";
import { WindowsOutputTranscript } from "../windows-output-transcript.js";

const { queryOemPage } = vi.hoisted(() => ({ queryOemPage: vi.fn(async () => 949) }));

vi.mock("../../main/windows-path-kind-launcher.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../main/windows-path-kind-launcher.js")>(),
  queryWindowsOemCodePage: queryOemPage,
}));

const WHOAMI_HEADING = Buffer.from("0d0ab1d7b7ec20c1a4bab80d0a", "hex");
const IPCONFIG_HEADING = Buffer.from("0d0a57696e646f777320495020b1b8bcba0d0a", "hex");
const OEM = "euc-kr";

const roots: string[] = [];
afterAll(() => { scratch.removeAveScratchDirIfEmpty(); });
afterEach(async () => {
  for (const root of roots.splice(0)) await cleanupTmpDir(root);
});

describe("Windows shell output decoding", () => {
  it.skipIf(process.platform !== "win32")("waits for final decoding when reading completion after close", async () => {
    const lookup = deferred<number>();
    queryOemPage.mockReturnValueOnce(lookup.promise);
    const sessionId = "native-completion";
    const child = new EventEmitter() as ChildProcess;
    const stdout = new PassThrough();
    Object.assign(child, { stdout, stderr: new PassThrough(), kill: () => true });
    const shellId = backgroundShellManager.register({ sessionId, child, command: "fixture", startedAt: "" });
    try {
      stdout.write(WHOAMI_HEADING);
      child.emit("close", 0);
      const read = backgroundShellManager.waitForOutput(sessionId, shellId, 1000, undefined, "completion")
        .then(() => backgroundShellManager.read(sessionId, shellId));
      const first = await Promise.race([read, new Promise<void>((resolve) => setImmediate(resolve))]);
      expect(first).toBeUndefined();
      lookup.resolve(949);
      expect(await read).toMatchObject({ status: "exited", output: new TextDecoder(OEM).decode(WHOAMI_HEADING) });
    } finally {
      lookup.resolve(949);
      backgroundShellManager._resetForTest();
    }
  });

  it.skipIf(process.platform !== "win32")("keeps the live cursor when completing a decoded background read", async () => {
    const sessionId = "native-live-cursor";
    const child = new EventEmitter() as ChildProcess;
    const stdout = new PassThrough();
    Object.assign(child, { stdout, stderr: new PassThrough(), kill: () => true });
    const shellId = backgroundShellManager.register({ sessionId, child, command: "fixture", startedAt: "" });
    try {
      await afterQueuedCallbacks();
      stdout.write("\u2713");
      expect(backgroundShellManager.read(sessionId, shellId)?.output).toBe("\u2713");
      stdout.write(WHOAMI_HEADING);
      stdout.write("tail");
      const completion = backgroundShellManager.waitForOutput(sessionId, shellId, 1000, undefined, "completion");
      child.emit("close", 0);
      await completion;
      expect(backgroundShellManager.read(sessionId, shellId)).toMatchObject({
        status: "exited", output: `${new TextDecoder(OEM).decode(WHOAMI_HEADING)}tail`,
      });
      expect(backgroundShellManager.read(sessionId, shellId)?.output).toBe("");
    } finally {
      backgroundShellManager._resetForTest();
    }
  });

  it.skipIf(process.platform !== "win32")("returns the decoded handoff replay before artifact publication", async () => {
    const sessionId = "native-handoff-replay";
    const child = new EventEmitter() as ChildProcess;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    Object.assign(child, { stdout, stderr, kill: () => true });
    const artifact = deferred<ToolOutputArtifactInfo>();
    const publication = deferred<{ artifact: ToolOutputArtifactInfo }>();
    const capture = {
      captureId: "handoff-output", append: () => true, waitForDrain: async () => {},
      finish: vi.fn(() => artifact.promise),
    };
    const collector = _createOutputCollectorForTest({ stdout, stderr }, { retainForHandoff: true, captureFactory: () => capture });
    const replay = collector.backgroundReplay;
    if (replay === undefined) throw new Error("Missing native replay");
    stdout.on("data", collector.collect);
    stdout.write("\u2713");
    const initial = collector.handoffSnapshot();
    const shellId = backgroundShellManager.register({
      sessionId, child, command: "fixture", startedAt: "", captureOutput: false,
      initialOutput: initial.output, initialOutputStart: initial.outputStart, initialOutputTruncated: initial.truncated,
      adoptedOutput: { replay, publication: publication.promise },
    });
    collector.handOffOutput((chunk) => backgroundShellManager.appendOutput(sessionId, shellId, chunk));
    const bytes = Buffer.concat([Buffer.from("\u2713"), WHOAMI_HEADING, Buffer.alloc(12_000, 0x61)]);
    stdout.write(bytes.subarray(Buffer.byteLength("\u2713")));
    vi.useFakeTimers();
    let finished: Promise<Record<string, unknown>> | undefined;
    try {
      const read = vi.fn(() => backgroundShellManager.read(sessionId, shellId));
      const completion = backgroundShellManager.waitForOutput(sessionId, shellId, 1000, undefined, "completion").then(read);
      await vi.advanceTimersByTimeAsync(999);
      expect(read).not.toHaveBeenCalled();
      collector.finishBackground();
      child.emit("close", 0);
      finished = collector.finish(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(capture.finish).toHaveBeenCalledOnce();
      const readBeforeDeadline = read.mock.calls.length;
      await vi.advanceTimersByTimeAsync(1);
      expect(await completion).toMatchObject({ status: "exited", output: new TextDecoder(OEM).decode(bytes) });
      expect(readBeforeDeadline).toBe(1);
    } finally {
      artifact.resolve({ version: 1, captureId: capture.captureId, status: "unavailable", capturedBytes: 0, observedBytes: 0, capturedChars: 0 });
      if (finished) {
        await finished;
        publication.resolve({ artifact: await artifact.promise });
      }
      backgroundShellManager._resetForTest();
      vi.useRealTimers();
    }
  });

  it("expires the completion wait at its original deadline while handoff replay is pending", async () => {
    const sessionId = "native-handoff-deadline";
    const child = new EventEmitter() as ChildProcess;
    Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
    const replay = deferred<undefined>();
    const shellId = backgroundShellManager.register({
      sessionId, child, command: "fixture", startedAt: "", captureOutput: false,
      adoptedOutput: { replay: replay.promise, publication: Promise.resolve({}) },
    });

    vi.useFakeTimers();
    try {
      const onCompletion = vi.fn();
      const completion = backgroundShellManager.waitForOutput(sessionId, shellId, 1000, undefined, "completion")
        .then(onCompletion);
      await vi.advanceTimersByTimeAsync(500);
      child.emit("close", 0);
      await vi.advanceTimersByTimeAsync(499);
      expect(onCompletion).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(onCompletion).toHaveBeenCalledOnce();
      await completion;
    } finally {
      replay.resolve(undefined);
      backgroundShellManager._resetForTest();
      vi.useRealTimers();
    }
  });

  it.each([
    [WHOAMI_HEADING, "\r\n\uadf8\ub8f9 \uc815\ubcf4\r\n"],
    [IPCONFIG_HEADING, "\r\nWindows IP \uad6c\uc131\r\n"],
  ])("decodes a masked native heading across one-byte chunks", (bytes, expected) => {
    const output = new WindowsOutputTranscript(OEM, bytes.length);
    let live = "";
    for (const byte of bytes) live += output.write("stdout", Buffer.of(byte));
    live += output.end();
    expect(live).toBe(expected);
    expect(output.text(bytes.length)).toBe(expected);
  });

  it.each([
    [437, 0x9b, "\u00a2"],
    [850, 0x9b, "\u00f8"],
    [852, 0x9b, "\u0164"],
    [866, 0x9b, "\u042b"],
  ])("decodes a representative high byte in OEM page %i", (page, byte, expected) => {
    const label = resolveOemLabel(() => page);
    if (!label) throw new Error("Expected a supported OEM page");
    const output = new WindowsOutputTranscript(label, 2);
    expect(output.write("stdout", Buffer.of(byte, 0x21))).toBe(`${expected}!`);
    expect(output.text(2)).toBe(`${expected}!`);
  });

  it("preserves split UTF-8 sequences independently on the two pipes", () => {
    const utf8 = Buffer.from("\u{1f680}");
    const output = new WindowsOutputTranscript(OEM, 32);
    expect(output.write("stdout", utf8.subarray(0, 2))).toBe("");
    expect(output.write("stderr", WHOAMI_HEADING)).toBe("\r\n\uadf8\ub8f9 \uc815\ubcf4\r\n");
    expect(output.write("stdout", utf8.subarray(2))).toBe("\u{1f680}");
    expect(output.end()).toBe("");
    expect(output.switched).toBe(true);
    expect(output.text(32)).toBe("\r\n\uadf8\ub8f9 \uc815\ubcf4\r\n\u{1f680}");
  });

  it("keeps delivered progress and publishes the final replay in the same encoding as the result", async () => {
    const directory = mkdtempSync(join(tmpdir(), "ave-native-output-"));
    roots.push(directory);
    const sessions = join(directory, "sessions");
    mkdirSync(sessions);
    const store = new ToolOutputArtifactStore(sessions);
    const session = "3138f9c6-89f0-4645-85ea-2c205f9523f4";
    const tool = "native_output";
    const capture = store.start(session, tool);
    const initial = Buffer.from(`${"\u00a9".repeat(4096)}\n`);
    const output = new WindowsOutputTranscript(OEM, 32_000);
    const events: string[] = [];
    const progress = createLiveOutputStream({ write: (text) => events.push(text), end() {} });
    progress.writeText(output.write("stdout", initial));
    expect(events).toEqual([initial.toString()]);
    progress.writeText(output.write("stdout", WHOAMI_HEADING));
    progress.writeText(output.write("stderr", Buffer.from("\u2713")));
    progress.writeText(output.write("stdout", IPCONFIG_HEADING));
    progress.writeText(output.end());
    progress.close();
    expect(events.join("")).toBe([initial.toString(), new TextDecoder(OEM).decode(WHOAMI_HEADING), "\u2713",
      new TextDecoder(OEM).decode(IPCONFIG_HEADING)].join(""));
    const final = [new TextDecoder(OEM).decode(Buffer.concat([initial, WHOAMI_HEADING])), "\u2713",
      new TextDecoder(OEM).decode(IPCONFIG_HEADING)].join("");
    expect(output.text(32_000)).toBe(final);
    const info = await output.publish(capture, false);
    expect(info.status).toBe("complete");
    expect(store.read(session, tool, info)).toBe(final);
  });

  it.skipIf(process.platform !== "win32").each(["complete", "overflow", "observed"] as const)(
    "keeps direct background replay consistent with the artifact for %s output", async (scenario) => {
    const directory = mkdtempSync(join(tmpdir(), "ave-background-native-output-"));
    roots.push(directory);
    const sessions = join(directory, "sessions");
    mkdirSync(sessions);
    const store = new ToolOutputArtifactStore(sessions);
    const sessionId = "3138f9c6-89f0-4645-85ea-2c205f9523f4";
    const tool = "background_native_output";
    const capture = store.start(sessionId, tool);
    const settle = vi.spyOn(capture, "finish");
    const append = capture.append.bind(capture);
    let largestAppend = 0;
    capture.append = (chunk) => {
      largestAppend = Math.max(largestAppend, chunk.byteLength);
      return append(chunk);
    };
    const child = new EventEmitter() as ChildProcess;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    Object.assign(child, { stdout, stderr, kill: () => true });
    const shellId = backgroundShellManager.register({
      sessionId, child, command: "fixture", startedAt: "", outputCaptureFactory: () => capture,
    });
    const initial = Buffer.from("\u00a9".repeat(MAX_OUTPUT_CHARS / 2));
    try {
      if (scenario !== "complete") {
        const padding = Buffer.alloc(16_384, 0x61);
        let remaining = MAX_TOOL_RESULT_ARTIFACT_BYTES - initial.length - WHOAMI_HEADING.length - 4;
        while (remaining > 0) {
          const size = Math.min(remaining, padding.length);
          stderr.write(padding.subarray(0, size));
          remaining -= size;
        }
      }
      stdout.write(initial);
      if (scenario === "observed") {
        expect(backgroundShellManager.read(sessionId, shellId)?.output.endsWith(initial.toString())).toBe(true);
      }
      stderr.write("err\n");
      stdout.write(WHOAMI_HEADING);
      if (scenario !== "complete") stderr.write("outside the retained prefix");
      child.emit("close", 0);
      await vi.waitFor(() => expect(settle).toHaveBeenCalledOnce());
      const info = await settle.mock.results[0].value;
      const expected = [
        new TextDecoder(OEM).decode(initial), "err\n", new TextDecoder(OEM).decode(WHOAMI_HEADING),
      ].join("");
      await new Promise<void>((resolve) => setImmediate(resolve));
      const result = backgroundShellManager.read(sessionId, shellId);
      const artifact = store.read(sessionId, tool, info);
      expect(largestAppend).toBeGreaterThan(0);
      expect(largestAppend).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_PENDING_BYTES / 8);
      if (scenario === "complete") {
        expect(artifact).toBe(expected);
        expect(result?.output).toBe(expected);
      } else {
        expect(info.status).toBe("partial");
        expect(artifact?.includes("outside the retained prefix")).toBe(false);
        if (scenario === "overflow") {
          expect(result?.truncated).toBe(true);
          expect(result?.output).toBe(artifact?.slice(-MAX_OUTPUT_CHARS));
        } else {
          expect(result?.output).toBe(`err\n${new TextDecoder(OEM).decode(WHOAMI_HEADING)}outside the retained prefix`);
        }
      }
    } finally {
      backgroundShellManager._resetForTest();
    }
  });

  it.skipIf(process.platform !== "win32")("reassembles the same stream across observation and the live collector handoff", async () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const observed = vi.fn<(text: string) => void>();
    const finish = vi.fn();
    const progress = vi.fn<(text: string) => void>();
    const handedOff = vi.fn<(text: string) => void>();
    const collector = _createOutputCollectorForTest({ stdout, stderr }, {
      retainForHandoff: true,
      progress: { write: progress, end() {} },
      observation: { write: observed, finish, signal: new AbortController().signal, bindEgress() {}, releaseHeldOutput() {}, revoke() {} },
    });
    // Let the mocked async lookup resolve before asserting live OEM output.
    await new Promise<void>((resolve) => setImmediate(resolve));
    stdout.on("data", collector.collect);
    stderr.on("data", collector.collectStderr);
    const utf8 = Buffer.from("\u{1f680}");
    stdout.write(Buffer.from("start"));
    stdout.write(utf8.subarray(0, 2));
    expect(collector.handoffSnapshot().output).toBe("start");
    collector.handOffOutput(handedOff);
    stderr.write(WHOAMI_HEADING);
    stdout.write(utf8.subarray(2));
    collector.finishBackground();
    collector.finishObservation({ kind: "ran", status: "completed", exitCode: 0 });
    await collector.finish(false);
    const tail = "\r\n\uadf8\ub8f9 \uc815\ubcf4\r\n\u{1f680}";
    expect(progress.mock.calls.flat().join("")).toBe("start");
    expect(handedOff.mock.calls.flat().join("")).toBe(tail);
    expect(observed.mock.calls.flat().join("")).toBe(`start${tail}`);
    expect(finish).toHaveBeenCalledOnce();
    expect((await collector.backgroundReplay)?.output).toBe(`start${tail}`);
  });

  it("finalizes in OEM when lookup resolves after the invalid bytes arrived", async () => {
    let label: string | undefined;
    const output = new WindowsOutputTranscript(() => label, 16);
    const initial = output.write("stderr", WHOAMI_HEADING);
    expect(initial).toBe(WHOAMI_HEADING.toString("utf8"));
    output.end();
    label = OEM;
    await output.resolveEncoding(Promise.resolve(label));
    expect(output.text(16)).toBe("\r\n\uadf8\ub8f9 \uc815\ubcf4\r\n");
  });

  it.skipIf(process.platform !== "win32").each([false, true])(
    "keeps a 9,000-byte foreground preview when scratch is unavailable (over raw cap: %s)", async (overRawCap) => {
      const unavailable = vi.spyOn(scratch, "ensureAveScratchDir").mockReturnValue({
        ok: false, path: tmpdir(), reason: "unavailable",
      });
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const collector = _createOutputCollectorForTest({ stdout, stderr });
      try {
        const input = "a".repeat(9000);
        collector.collect(Buffer.from(input));
        if (overRawCap) collector.collect(Buffer.alloc(48_000, 0x20));
        await collector.finish(false);
        expect(unavailable).toHaveBeenCalled();
        expect(collector.format()).toBe(overRawCap ? `${input}\n...[truncated]...` : input);
      } finally {
        unavailable.mockRestore();
      }
    },
  );

  it("omits a split OEM character at the foreground raw preview cap", () => {
    const cap = 48_000;
    const output = new WindowsOutputTranscript(OEM, cap);
    try {
      output.write("stdout", Buffer.alloc(cap - 1, 0x61));
      output.write("stdout", Buffer.of(0xb1));
      output.write("stdout", Buffer.of(0xd7));
      output.end();
      expect(output.text(cap)).toBe("a".repeat(cap - 1));
    } finally {
      output.dispose();
    }
  });

  it.each(["raw", "encoded"] as const)("omits a split character at the %s artifact byte cap", async (cap) => {
    const output = new WindowsOutputTranscript(OEM, MAX_TOOL_RESULT_ARTIFACT_BYTES);
    const decoder = new StringDecoder("utf8");
    const finish = vi.fn();
    let tail = "";
    try {
      const padding = Buffer.alloc(8192, 0x61);
      const prefix = MAX_TOOL_RESULT_ARTIFACT_BYTES - (cap === "raw" ? 1 : 2);
      for (let offset = 0; offset < prefix; offset += padding.length) {
        output.write("stdout", padding.subarray(0, prefix - offset));
      }
      output.write("stdout", Buffer.of(0xb1, 0xd7));
      output.end();
      await output.publish({
        captureId: "fixture",
        append(bytes) { tail = (tail + decoder.write(Buffer.from(bytes))).slice(-8); return true; },
        waitForDrain: async () => {},
        finish,
      }, false);
      expect(tail).toBe("aaaaaaaa");
      expect(output.backgroundTail(8)).toMatchObject({ output: tail, truncated: true });
      expect(finish).toHaveBeenCalledWith(false, true);
    } finally {
      output.dispose();
    }
  });

  it("preserves UTF-8 replacement behavior if OEM lookup fails or is unsupported", () => {
    const unavailable = resolveOemLabel(() => { throw new Error("unavailable"); });
    expect(unavailable).toBeUndefined();
    expect(resolveOemLabel(() => 99999)).toBeUndefined();
    const decoder = new WindowsOutputDecoder(unavailable);
    expect(decoder.write(WHOAMI_HEADING) + decoder.end()).toBe(WHOAMI_HEADING.toString("utf8"));
    expect(decoder.switched).toBe(false);
  });
});
