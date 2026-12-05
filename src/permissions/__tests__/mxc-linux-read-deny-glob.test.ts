import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, posix } from "node:path";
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

  it.runIf(process.platform !== "win32")("projects a user glob rooted above the saved-session directory", async () => {
    const { projectLinuxSavedSessionDenies } = await import("../mxc-linux.js");
    const { posixPolicyLookups } = await import("../mxc-posix.js");
    const profile = join(root, "configured-history");
    const sessions = posix.join(profile, "sessions");
    mkdirSync(sessions, { recursive: true });
    vi.stubEnv("AVE_HOME", profile);
    try {
      const rule = `${root}/configured-*`;
      const plan = await projectLinuxSavedSessionDenies({
        denyRead: [rule], userDenyRead: [rule], grants: [root],
        lookups: posixPolicyLookups(root, false), signal: new AbortController().signal,
      });
      expect(plan.denyRead).toEqual([]);
      expect(plan.userDenyRead).toEqual([]);
      expect(plan.rows).toEqual([expect.objectContaining({ path: profile, access: "denied", reason: "user-deny", literal: true })]);
    } finally {
      vi.unstubAllEnvs();
    }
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

  it.skipIf(process.platform === "win32")("matches source path normalization for literal names, patterns and symlinked parents", async () => {
    const source = await import("@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js");
    const local = await import("../sandbox-path-spelling.js");
    const target = join(root, "target");
    const link = join(root, "link");
    mkdirSync(target);
    writeFileSync(join(target, "name[1]"), "");
    symlinkSync(target, link, "dir");
    const rows = [
      ["~/child"],
      [relative(process.cwd(), join(target, "child"))],
      [`${link}/**/child`],
      [join(link, "name[1]"), { literal: true }],
      [join(link, "missing")],
    ] as const;
    for (const [path, opts] of rows) {
      expect(local.normalizePathForSandbox(path, opts)).toBe(source.normalizePathForSandbox(path, opts));
    }
  });
});

it("matches the source glob walker steps and masks on anchored names and re-exposed roots", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ave-glob-parity-"));
  try {
    const anchor = join(root, "root[1]");
    const nested = join(anchor, "a", "secrets");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, "key"), "");
    symlinkSync(nested, join(anchor, "secrets"), "dir");
    const original = await vi.importActual<typeof import("@anthropic-ai/sandbox-runtime/dist/sandbox/read-deny-glob.js")>(
      "@anthropic-ai/sandbox-runtime/dist/sandbox/read-deny-glob.js",
    );
    const vendored = await import("../linux-read-deny-glob.js");
    for (const tail of ["**/secrets/**", "**/secrets/k?y", "a/sec[rs]ets/*"]) {
      const pattern = `${anchor}/${tail}`;
      const expectedUnread = new Set<string>();
      const actualUnread = new Set<string>();
      const expected = original.expandReadDenyGlobLinuxSteps(pattern, [nested], expectedUnread, { anchor });
      const actual = vendored.expandReadDenyGlobLinuxSteps(pattern, [nested], actualUnread, { anchor });
      let next = expected.next();
      for (; !next.done; next = expected.next()) expect(actual.next()).toEqual(next);
      expect(actual.next()).toEqual(next);
      expect(actualUnread).toEqual(expectedUnread);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
