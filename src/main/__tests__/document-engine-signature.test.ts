import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyDocumentEngineAppSignature, type DocumentEngineSignatureTiming } from "../document-engine-signature.js";
import { runDocumentEngineSystemCommand } from "../document-engine-system-command.js";

vi.mock("../document-engine-system-command.js", () => ({ runDocumentEngineSystemCommand: vi.fn() }));

afterEach(() => { vi.resetAllMocks(); });

const PUBLISHER_IDENTITY =
  "Identifier=org.libreoffice.script\nTeamIdentifier=7P5S3ZLCN7\nAuthority=Developer ID Application: The Document Foundation (7P5S3ZLCN7)\n";

describe("the installed LibreOffice app's publisher signature", () => {
  it("requires valid native signatures and the exact developer identity", async () => {
    const path = "/engine/soffice";
    const signal = new AbortController().signal;
    const run = vi.mocked(runDocumentEngineSystemCommand);
    run.mockImplementation(async (_command, args) => args[0] === "--display" ? PUBLISHER_IDENTITY : "");
    const timing: DocumentEngineSignatureTiming = {};
    await expect(verifyDocumentEngineAppSignature(path, signal, "admission", timing)).resolves.toBeUndefined();
    expect(timing).toEqual({ publisherMs: expect.any(Number) });
    expect(run.mock.calls).toEqual([
      ["/usr/bin/codesign", ["--display", "--verbose=4", path], signal],
      ["/usr/sbin/spctl", ["--assess", "--type", "execute", "--verbose=4", path], expect.any(AbortSignal)],
      ["/usr/bin/codesign", ["--verify", "--deep", "--strict", path], expect.any(AbortSignal)],
    ]);
    run.mockImplementation(async () => "Identifier=org.libreoffice.script\nTeamIdentifier=OTHER\n");
    const rejectedTiming: DocumentEngineSignatureTiming = {};
    await expect(verifyDocumentEngineAppSignature(path, signal, "admission", rejectedTiming)).rejects.toThrow("signature is invalid");
    expect(rejectedTiming).toEqual({ publisherMs: expect.any(Number) });
  });

  it.each(["--assess", "--verify"])("runs both admission checks side by side, and a refusal by %s ends the other before it is reported", async (refusing) => {
    const running = new Set<string>();
    let bothRan = false;
    vi.mocked(runDocumentEngineSystemCommand).mockImplementation(async (_command, args, signal) => {
      const [name = ""] = args;
      if (name === "--display") return PUBLISHER_IDENTITY;
      running.add(name);
      await Promise.resolve();
      bothRan ||= running.size === 2;
      if (name !== refusing) await new Promise((resolve) => { signal.addEventListener("abort", resolve, { once: true }); });
      await new Promise((resolve) => { setTimeout(resolve, 5); });
      running.delete(name);
      throw name === refusing ? new Error(`Refused by ${name}`) : signal.reason;
    });
    await expect(verifyDocumentEngineAppSignature("/engine/soffice", new AbortController().signal, "admission")).rejects.toThrow(`Refused by ${refusing}`);
    expect(bothRan).toBe(true);
    expect(running.size).toBe(0);
  });

  it("ends both admission checks when the caller cancels", async () => {
    const caller = new AbortController();
    let ended = 0;
    vi.mocked(runDocumentEngineSystemCommand).mockImplementation(async (_command, args, signal) => {
      if (args[0] === "--display") return PUBLISHER_IDENTITY;
      await new Promise((resolve) => { signal.addEventListener("abort", resolve, { once: true }); });
      ended += 1;
      throw signal.reason;
    });
    const verifying = verifyDocumentEngineAppSignature("/engine/soffice", caller.signal, "admission");
    setTimeout(() => { caller.abort(new Error("Cancelled by the caller")); }, 5);
    await expect(verifying).rejects.toThrow("Cancelled by the caller");
    expect(ended).toBe(2);
  });

  it("checks only the publisher at launch, not the execution policy or the whole bundle", async () => {
    const path = "/engine/soffice";
    const signal = new AbortController().signal;
    const run = vi.mocked(runDocumentEngineSystemCommand);
    run.mockImplementation(async (_command, args) => args[0] === "--display" ? PUBLISHER_IDENTITY : "");
    const timing: DocumentEngineSignatureTiming = {};
    await verifyDocumentEngineAppSignature(path, signal, "launch", timing);
    expect(run.mock.calls).toEqual([["/usr/bin/codesign", ["--display", "--verbose=4", path], signal]]);
    expect(timing).toEqual({ publisherMs: expect.any(Number) });
  });
});
