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
    expect(timing).toEqual({ publisherMs: expect.any(Number), assessmentMs: expect.any(Number), sealMs: expect.any(Number) });
    expect(run.mock.calls).toEqual([
      ["/usr/bin/codesign", ["--display", "--verbose=4", path], signal],
      ["/usr/sbin/spctl", ["--assess", "--type", "execute", "--verbose=4", path], signal],
      ["/usr/bin/codesign", ["--verify", "--deep", "--strict", path], signal],
    ]);
    run.mockImplementation(async () => "Identifier=org.libreoffice.script\nTeamIdentifier=OTHER\n");
    const rejectedTiming: DocumentEngineSignatureTiming = {};
    await expect(verifyDocumentEngineAppSignature(path, signal, "admission", rejectedTiming)).rejects.toThrow("signature is invalid");
    expect(rejectedTiming).toEqual({ publisherMs: expect.any(Number) });
  });

  it("refuses a seal broken during the readiness execution assessment", async () => {
    let sealBroken = false;
    vi.mocked(runDocumentEngineSystemCommand).mockImplementation(async (_command, args) => {
      if (args[0] === "--display") return PUBLISHER_IDENTITY;
      if (args[0] === "--assess") sealBroken = true;
      if (args[0] === "--verify" && sealBroken) throw new Error("Invalid bundle seal");
      return "";
    });
    await expect(verifyDocumentEngineAppSignature("/engine/soffice", new AbortController().signal, "readiness")).rejects.toThrow("Invalid bundle seal");
  });

  it("checks the publisher and deep seal at launch without assessing execution policy", async () => {
    const path = "/engine/soffice";
    const signal = new AbortController().signal;
    const run = vi.mocked(runDocumentEngineSystemCommand);
    run.mockImplementation(async (_command, args) => args[0] === "--display" ? PUBLISHER_IDENTITY : "");
    const timing: DocumentEngineSignatureTiming = {};
    await verifyDocumentEngineAppSignature(path, signal, "launch", timing);
    expect(run.mock.calls).toEqual([
      ["/usr/bin/codesign", ["--display", "--verbose=4", path], signal],
      ["/usr/bin/codesign", ["--verify", "--deep", "--strict", path], signal],
    ]);
    expect(timing).toEqual({ publisherMs: expect.any(Number), sealMs: expect.any(Number) });
  });
});
