import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { ToolOutputArtifactStore } from "../../memory/tool-output-artifact-store.js";
import { MAX_OUTPUT_CHARS, backgroundShellManager } from "../shell-tools.js";
import { createLiveOutputStream } from "../tool-output-progress.js";
import { resolveOemLabel, WindowsOutputDecoder } from "../windows-output-decoder.js";
import { WindowsOutputTranscript } from "../windows-output-transcript.js";

vi.mock("../../main/windows-path-kind-launcher.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../main/windows-path-kind-launcher.js")>(),
  queryWindowsOemCodePage: async () => 949,
}));

const WHOAMI_HEADING = Buffer.from("0d0ab1d7b7ec20c1a4bab80d0a", "hex");
const IPCONFIG_HEADING = Buffer.from("0d0a57696e646f777320495020b1b8bcba0d0a", "hex");
const OEM = "euc-kr";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await cleanupTmpDir(root);
});

describe("Windows shell output decoding", () => {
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
    [852, 0x9b, "\u0165"],
    [866, 0x9b, "\u042b"],
  ])("decodes a representative high byte in OEM page %i", (page, byte, expected) => {
    const label = resolveOemLabel(() => page);
    expect(label).toBeDefined();
    const output = new WindowsOutputTranscript(label!, 2);
    expect(output.write("stdout", Buffer.of(byte, 0x21))).toBe(expected + "!");
    expect(output.text(2)).toBe(expected + "!");
  });

  it("preserves split UTF-8 sequences independently on the two pipes", () => {
    const utf8 = Buffer.from("\u{1f680}");
    const output = new WindowsOutputTranscript(OEM, 32);
    expect(output.write("stdout", utf8.subarray(0, 2))).toBe("");
    expect(output.write("stderr", Buffer.from("err"))).toBe("err");
    expect(output.write("stdout", utf8.subarray(2))).toBe("\u{1f680}");
    expect(output.end()).toBe("");
    expect(output.switched).toBe(false);
    expect(output.text(32)).toBe("err\u{1f680}");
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

  it.skipIf(process.platform !== "win32")("replays direct background output and its artifact with the same encoding", async () => {
    const directory = mkdtempSync(join(tmpdir(), "ave-background-native-output-"));
    roots.push(directory);
    const sessions = join(directory, "sessions");
    mkdirSync(sessions);
    const store = new ToolOutputArtifactStore(sessions);
    const sessionId = "3138f9c6-89f0-4645-85ea-2c205f9523f4";
    const tool = "background_native_output";
    const capture = store.start(sessionId, tool);
    const settle = vi.spyOn(capture, "finish");
    const child = new EventEmitter() as ChildProcess;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    Object.assign(child, { stdout, stderr, kill: () => true });
    const shellId = backgroundShellManager.register({
      sessionId, child, command: "fixture", startedAt: "", outputCaptureFactory: () => capture,
    });
    const initial = Buffer.from("\u00a9".repeat(MAX_OUTPUT_CHARS / 2));
    try {
      stdout.write(initial);
      stderr.write("err\n");
      stdout.write(WHOAMI_HEADING);
      child.emit("close", 0);
      await vi.waitFor(() => expect(settle).toHaveBeenCalledOnce());
      const info = await settle.mock.results[0].value;
      const expected = [
        new TextDecoder(OEM).decode(initial), "err\n", new TextDecoder(OEM).decode(WHOAMI_HEADING),
      ].join("");
      expect(store.read(sessionId, tool, info)).toBe(expected);
      await vi.waitFor(() => expect(backgroundShellManager.read(sessionId, shellId)?.output).toBe(expected));
    } finally {
      backgroundShellManager._resetForTest();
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
