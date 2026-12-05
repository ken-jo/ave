import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@anthropic-ai/sandbox-runtime/dist/sandbox/read-deny-glob.js", () => {
  throw new Error("Linux container planning reached the wrap runtime glob module");
});

describe("Linux read-deny glob expansion", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(realpathSync(tmpdir()), "ave-read-deny-"));
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("loads the Linux container planner without the wrap runtime glob module", async () => {
    expect((await import("../mxc-linux.js")).projectLinuxSavedSessionDenies).toBeTypeOf("function");
  });

  it("keeps a nested mask when its denied ancestor is re-exposed and follows link targets", async () => {
    const { expandReadDenyGlobLinuxSteps, finishInTurns } = await import("../linux-read-deny-glob.js");
    const base = join(root, "session[1]");
    const matched = join(base, "nested", "secrets");
    const outer = join(base, "secrets");
    const target = join(root, "outside");
    mkdirSync(outer, { recursive: true });
    mkdirSync(matched, { recursive: true });
    mkdirSync(target);
    writeFileSync(join(outer, "a"), "");
    writeFileSync(join(matched, "b"), "");
    symlinkSync(target, join(matched, "link"), "dir");
    const denied = await finishInTurns(
      expandReadDenyGlobLinuxSteps(`${base}/**/secrets/**`, [], new Set(), { anchor: base }),
    );
    expect(denied).toEqual([target, matched, outer].sort());
    const nested = join(outer, "secrets");
    mkdirSync(nested);
    writeFileSync(join(nested, "c"), "");
    const exposed = await finishInTurns(
      expandReadDenyGlobLinuxSteps(`${base}/**/secrets/**`, [outer], new Set(), { anchor: base }),
    );
    expect(exposed).toEqual([...denied, join(outer, "a"), nested].sort());
  });

  it("yields to the event loop and checks cancellation before resuming", async () => {
    const { finishInTurns } = await import("../linux-read-deny-glob.js");
    const controller = new AbortController();
    const reason = new Error("cancel deny walk");
    const now = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(20);
    try {
      const result = finishInTurns(
        (function* () {
          setImmediate(() => controller.abort(reason));
          yield;
          throw new Error("cancelled walk resumed");
        })(),
        controller.signal,
      );
      await expect(result).rejects.toBe(reason);
    } finally {
      now.mockRestore();
    }
  });
});
