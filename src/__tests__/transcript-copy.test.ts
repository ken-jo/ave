import { mkdtemp, readFile, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { BaseWindow } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COPY_FILE_BYTES } from "../shared/transcript-blocks.js";
import { expireTranscriptCopies, transferTranscript } from "../main/transcript-copy.js";

const profile = vi.hoisted(() => ({ path: "" }));
vi.mock("electron", () => ({ app: { getPath: () => profile.path }, clipboard: {}, ClipboardItem: class {}, shell: {} }));
vi.mock("../shared/ave-home.js", async importOriginal => ({
  ...await importOriginal<typeof import("../shared/ave-home.js")>(),
  assertAveHomeRuntimeBoundary: () => {},
}));
vi.mock("../main/storage/feature-namespace.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../main/storage/feature-namespace.js")>();
  const fixture = () => actual.openFeatureNamespace("runtime", profile.path, { role: "ordinary" });
  return {
    ...actual,
    openFeatureNamespace: () => ({
      get dir() { return fixture().dir; },
      childDir: (name: string) => fixture().childDir(name),
      createFile: (name: string) => fixture().createFile(name),
    }),
  };
});
vi.mock("../main/desktop-approval-presentation.js", () => ({ pickNativeSavePath: vi.fn() }));

const window = { isFocused: () => true, isDestroyed: () => false } as BaseWindow;
const text = "😀".repeat(COPY_FILE_BYTES / 4);
const selection = { action: "copy", sessionId: "session", text } as const;

describe("transcript file publication", () => {
  beforeEach(async () => { profile.path = await mkdtemp(join(tmpdir(), "ave-transcript-copy-")); });
  afterEach(async () => { await rm(profile.path, { recursive: true }); });

  it("writes the complete UTF-8 selection above the byte threshold and expires only its file", async () => {
    const document = new AbortController();
    const publish = vi.fn<(path: string) => Promise<void>>().mockResolvedValue(undefined);
    expect((await transferTranscript(selection, document.signal, window, () => true, publish)).ok).toBe(false);
    const request = { ...selection, text: `${text}한` };
    const result = await transferTranscript(request, document.signal, window, () => true, publish);
    expect(result.ok).toBe(true);
    expect(publish).toHaveBeenCalledOnce();
    const path = publish.mock.calls[0][0];
    expect(await readFile(path, "utf8")).toBe(request.text);
    await utimes(path, 0, 0);
    await expireTranscriptCopies();
    expect(await readdir(dirname(path))).toEqual([]);
  });

  it("removes a copy after a day while the app keeps running", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const publish = vi.fn<(path: string) => Promise<void>>().mockResolvedValue(undefined);
      await transferTranscript({ ...selection, text: `${text}a` }, new AbortController().signal, window, () => true, publish);
      const root = dirname(publish.mock.calls[0][0]);
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
      await vi.advanceTimersByTimeAsync(23 * 60 * 60 * 1000);
      expect(await readdir(root)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
      await vi.waitFor(async () => expect(await readdir(root)).toEqual([]));
    } finally { vi.useRealTimers(); }
  });

  it("drops an incomplete file on publication failure and rechecks authority after writing", async () => {
    const document = new AbortController();
    const publish = vi.fn<(path: string) => Promise<void>>().mockRejectedValue(new Error("Clipboard write failed"));
    const request = { ...selection, text: `${text}a` };
    expect((await transferTranscript(request, document.signal, window, () => true, publish)).ok).toBe(false);
    const root = dirname(publish.mock.calls[0][0]);
    const copy = transferTranscript(request, document.signal, window, () => true, publish);
    document.abort();
    expect((await copy).ok).toBe(false);
    expect(publish).toHaveBeenCalledOnce();
    expect(await readdir(root)).toEqual([]);
  });
});
