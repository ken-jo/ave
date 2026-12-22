import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { SessionRepository } from "../session-repository.js";

const io = vi.hoisted(() => vi.fn());

vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const observe = (source: object) => Object.fromEntries(Object.entries(source).map(([key, value]) => {
    if (typeof value !== "function" || /^[A-Z]/.test(key)) return [key, value];
    return [key, (...args: unknown[]) => {
      io(key);
      return Reflect.apply(value, source, args);
    }];
  }));
  const observed = observe(fs);
  return { ...observed, default: observed, promises: observe(fs.promises) };
});

vi.mock("node:fs/promises", async () => {
  const { promises } = await import("node:fs");
  return { ...promises, default: promises };
});

it.each([[undefined, "1"], ["0", "1"], ["1", undefined]])("refuses page work before admission or I/O (%s, %s)", async (pages, index) => {
  vi.stubEnv("AVE_TRANSCRIPT_INDEX", index);
  vi.stubEnv("AVE_TRANSCRIPT_PAGES", pages);
  try {
    const { TranscriptPageService } = await import("../../ipc/transcript-page-service.js");
    const owner = { group: "main", document: new AbortController().signal, current: () => true, notify: vi.fn(), admit: vi.fn() };
    io.mockClear();
    const service = new TranscriptPageService();
    for (const action of ["open", "read", "locate", "ack", "cancel", "close"] as const) {
      expect(await service.dispatch(owner, action, {})).toEqual({ ok: false, error: "disabled" });
    }
    expect(owner.admit).not.toHaveBeenCalled();
    expect(io.mock.calls).toEqual([]);
  } finally { vi.unstubAllEnvs(); }
});

it.each([undefined, "0"])("rejects disabled diagnostics before repository or filesystem access (%s)", async flag => {
  vi.stubEnv("AVE_TRANSCRIPT_INDEX", flag);
  try {
    const repository = Object.create(SessionRepository.prototype) as SessionRepository;
    const capture = vi.spyOn(repository, "transcriptSource");
    io.mockClear();
    const { ensureIndex } = await import("../transcript-index.js");
    await expect(ensureIndex({ repository, sessionId: randomUUID() })).rejects.toMatchObject({ code: "disabled" });
    expect(capture).not.toHaveBeenCalled();
    expect(io).not.toHaveBeenCalled();
  } finally { vi.unstubAllEnvs(); }
});
