import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, posix } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import golden from "./fixtures/mxc-linux-read-deny-glob-golden.json" with { type: "json" };

vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, readdirSync: vi.fn(fs.readdirSync), statSync: vi.fn(fs.statSync) };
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

  async function mockListingsWithinFixture(cannotRead: (dir: string) => boolean) {
    // Expose only the fixture's branch of the real filesystem to the glob walk.
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    return vi.mocked(readdirSync).mockImplementation(((dir: string, opts: { withFileTypes: true }) => {
      if (cannotRead(dir)) throw Object.assign(new Error("Unreadable directory"), { code: "EACCES" });
      const entries = fs.readdirSync(dir, opts);
      if (dir === root || !root.startsWith(dir === "/" ? dir : `${dir}/`)) return entries;
      const branch = posix.relative(dir, root).split("/")[0];
      return entries.filter(entry => entry.name === branch);
    }) as typeof readdirSync);
  }

  it.runIf(process.platform !== "win32")("projects a root-anchored user deny inside and outside saved sessions", async () => {
    const { projectLinuxSavedSessionDenies } = await import("../mxc-linux.js");
    const { posixPolicyLookups } = await import("../mxc-posix.js");
    const profile = join(root, "profile");
    const session = join(profile, "sessions", "first");
    const elsewhere = join(root, "elsewhere");
    const sibling = join(root, "sibling");
    mkdirSync(sibling);
    for (const dir of [session, elsewhere]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "history.json"), "");
      writeFileSync(join(dir, "visible.json"), "");
    }
    let unreadable: string | undefined;
    const listings = await mockListingsWithinFixture(dir => dir === unreadable);
    vi.stubEnv("AVE_HOME", profile);
    try {
      const rule = "/**/history.json";
      const project = () => projectLinuxSavedSessionDenies({
        denyRead: [rule], userDenyRead: [rule], grants: ["/", session, elsewhere],
        lookups: posixPolicyLookups(root, false), signal: new AbortController().signal,
      });
      const plan = await project();
      expect(plan.denyRead).toEqual([]);
      expect(plan.userDenyRead).toEqual([]);
      expect(plan.rows).toEqual([elsewhere, session].map(dir => expect.objectContaining({
        path: join(dir, "history.json"), access: "denied", reason: "user-deny", literal: true,
      })));
      unreadable = "/";
      await expect(project()).rejects.toThrow(`Cannot resolve Linux container read deny from /: ${rule}`);
      unreadable = sibling;
      await expect(project()).rejects.toThrow(`Cannot resolve Linux container read deny from ${sibling}: ${rule}`);
    } finally {
      listings.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  // The shared listing keeps the real path's failure beside what the short
  // name listed, so the root walk refuses whichever rule listed it first.
  it.runIf(process.platform !== "win32").each([
    { order: ["root", "session"] },
    { order: ["session", "root"] },
    { order: ["session", "visible", "root"] },
  ] as const)(
    "refuses an unreadable directory first listed through a shorter link (rules $order)",
    async ({ order }) => {
      const { projectLinuxSavedSessionDenies } = await import("../mxc-linux.js");
      const { posixPolicyLookups } = await import("../mxc-posix.js");
      const profile = join(root, "profile");
      const session = join(profile, "sessions", "first");
      const target = join(root, "long-physical-name-for-the-external-directory");
      const link = join(session, "link");
      mkdirSync(session, { recursive: true });
      mkdirSync(target);
      writeFileSync(join(target, "history.json"), "");
      symlinkSync(target, link, "dir");
      expect(link.length).toBeLessThan(target.length);
      const listings = await mockListingsWithinFixture(dir => dir === target);
      vi.stubEnv("AVE_HOME", profile);
      try {
        const named = {
          root: "/**/history.json",
          session: `${session}/**/history.json`,
          visible: `${session}/**/visible.json`,
        };
        const rules = order.map(rule => named[rule]);
        const projected = projectLinuxSavedSessionDenies({
          denyRead: rules, userDenyRead: rules, grants: [session],
          lookups: posixPolicyLookups(root, false), signal: new AbortController().signal,
        });
        // The root walk may reach the directory by either name first.
        const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        await expect(projected).rejects.toThrow(new RegExp(
          `^Cannot resolve Linux container read deny from (${literal(target)}|${literal(link)}): ${literal(named.root)}$`,
        ));
      } finally {
        listings.mockRestore();
        vi.unstubAllEnvs();
      }
    },
  );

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

  it.skipIf(process.platform === "win32")("matches recorded path normalization for literal names, patterns and symlinked parents", async () => {
    const local = await import("../sandbox-path-spelling.js");
    const target = join(root, "target");
    const link = join(root, "link");
    const home = join(root, "home");
    mkdirSync(home);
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
    vi.stubEnv("HOME", home);
    try {
      expect(rows.map(([path, opts]) => local.normalizePathForSandbox(path, opts)
        .replaceAll(home, "<HOME>").replaceAll(root, "<ROOT>"))).toEqual(golden.normalization);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

it.skipIf(process.platform === "win32")("matches recorded glob walker steps and masks on anchored names and re-exposed roots", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ave-glob-parity-"));
  try {
    const anchor = join(root, "root[1]");
    const nested = join(anchor, "a", "secrets");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, "key"), "");
    symlinkSync(nested, join(anchor, "secrets"), "dir");
    const { expandReadDenyGlobLinuxSteps } = await import("../linux-read-deny-glob.js");
    const normalize = (path: string) => path.replaceAll(root, "<ROOT>");
    for (const [tail, expected] of Object.entries(golden.walks)) {
      const unlisted = new Set<string>();
      const steps = expandReadDenyGlobLinuxSteps(`${anchor}/${tail}`, [nested], unlisted, { anchor });
      const yields: null[] = [];
      let step = steps.next();
      for (; !step.done; step = steps.next()) {
        expect(step.value).toBeUndefined();
        yields.push(null);
      }
      expect({ yields, masks: step.value.map(normalize), unlisted: [...unlisted].map(normalize) }).toEqual(expected);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe.skipIf(process.platform === "win32")("Linux read-deny glob on a tree it cannot fully read", () => {
  let root: string;
  let realFs: typeof import("node:fs");

  beforeEach(async () => {
    realFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    root = mkdtempSync(join(realpathSync(tmpdir()), "ave-read-deny-"));
  });

  afterEach(() => {
    vi.mocked(readdirSync).mockImplementation(realFs.readdirSync);
    vi.mocked(statSync).mockImplementation(realFs.statSync);
    rmSync(root, { recursive: true, force: true });
  });

  const denied = () => Object.assign(new Error("Unreadable"), { code: "EACCES" });
  const refuseListing = (refused: (dir: string) => boolean) => vi.mocked(readdirSync).mockImplementation(((dir: string, opts: { withFileTypes: true }) => {
    if (refused(dir)) throw denied();
    return realFs.readdirSync(dir, opts);
  }) as typeof readdirSync);

  async function expand(pattern: string, opts: Parameters<typeof import("../linux-read-deny-glob.js").expandReadDenyGlobLinuxSteps>[3] = {}) {
    const { expandReadDenyGlobLinuxSteps, finishInTurns } = await import("../linux-read-deny-glob.js");
    const unlistable = new Set<string>();
    const masks = await finishInTurns(expandReadDenyGlobLinuxSteps(pattern, [], unlistable, opts));
    return { masks, unlistable: [...unlistable] };
  }

  function file(...parts: string[]) {
    const path = join(root, ...parts);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "");
    return path;
  }

  it("refuses a pattern outside its anchor and a root pattern that would hide everything", async () => {
    await expect(expand(`${root}/a/*.key`, { anchor: join(root, "b") })).rejects.toThrow("does not lie beneath the anchor");
    await expect(expand("/**", { walkFromRoot: true })).rejects.toThrow("Cannot resolve Linux container read deny from /: /**");
    await expect(expand("/*/*.key")).resolves.toEqual({ masks: [], unlistable: [] });
  });

  it("denies an unreadable directory whole, for every pattern that shares the listing", async () => {
    file("open", "a.key");
    const closed = join(root, "closed");
    mkdirSync(closed);
    const listing = refuseListing(dir => dir === closed);
    const listings = new Map();
    expect(await expand(`${root}/**/*.key`, { listings })).toEqual({ masks: [closed, join(root, "open", "a.key")], unlistable: [closed] });
    expect(await expand(`${root}/**/*.pem`, { listings })).toEqual({ masks: [closed], unlistable: [closed] });
    expect(listing.mock.calls.filter(([dir]) => dir === closed)).toHaveLength(1);
  });

  it("names the mask that hides an unreadable directory below it", async () => {
    file("secrets", "a");
    const inner = join(root, "secrets", "inner");
    mkdirSync(inner);
    refuseListing(dir => dir === inner);
    const secrets = join(root, "secrets");
    expect(await expand(`${root}/**/secrets/**`)).toEqual({ masks: [secrets], unlistable: [secrets] });
  });

  it("denies a directory whole when only a link to it can be listed", async () => {
    const real = join(root, "a-much-longer-directory-name");
    file("a-much-longer-directory-name", "a.key");
    const short = join(root, "s");
    symlinkSync(real, short, "dir");
    refuseListing(dir => dir === real);
    const listings = new Map();
    const whole = { masks: [real], unlistable: [real] };
    expect(await expand(`${short}/*.key`, { listings, anchor: short })).toEqual(whole);
    expect(await expand(`${short}/*.pem`, { listings, anchor: short })).toEqual(whole);
  });

  it("covers a link by what it leads to, and by its holder when it leads to the root", async () => {
    const target = file("store", "deep", "a.key");
    const holder = join(root, "tree", "holder");
    mkdirSync(holder, { recursive: true });
    symlinkSync("/", join(holder, "all.key"), "dir");
    symlinkSync(join(root, "gone"), join(root, "tree", "dangling.key"));
    symlinkSync(root, join(root, "tree", "up"), "dir");
    symlinkSync(join(root, "store"), join(root, "tree", "store"), "dir");
    expect(await expand(`${root}/tree/**/*.key`)).toEqual({ masks: [target, holder].sort(), unlistable: [] });
  });

  it("keeps a link whose target cannot be inspected under its own name", async () => {
    const link = join(root, "vault.key");
    file("outside");
    symlinkSync(join(root, "outside"), link);
    vi.mocked(statSync).mockImplementation(((path: string, opts?: object) => {
      if (path === link) throw denied();
      return realFs.statSync(path, opts);
    }) as typeof statSync);
    expect(await expand(`${root}/*.key`)).toEqual({ masks: [link], unlistable: [] });
  });

  it("asks for the type of entries that a file system lists without one", async () => {
    const key = file("dir", "a.key");
    const linked = file("elsewhere", "b");
    symlinkSync(linked, join(root, "dir", "link.key"));
    const tooLong = "n".repeat(300);
    vi.mocked(readdirSync).mockImplementation(((dir: string, opts: { withFileTypes: true }) => {
      const names = realFs.readdirSync(dir, opts).map(entry => entry.name);
      const no = () => false;
      return [...names, ...(dir === join(root, "dir") ? [tooLong, "vanished"] : [])].map(name => ({
        name, isFile: no, isDirectory: no, isSymbolicLink: no, isFIFO: no, isSocket: no, isCharacterDevice: no, isBlockDevice: no,
      }));
    }) as unknown as typeof readdirSync);
    const unread = join(root, "dir", tooLong);
    expect(await expand(`${root}/**/*.key`)).toEqual({ masks: [key, unread, linked].sort(), unlistable: [unread] });
  });

  it("reads brackets that spell no set as text and matches a set across a separator", async () => {
    for (const name of ["[user-id].key", "[].key", "[open.key", "b.key", "r.key"]) file("d", name);
    const nested = file("x", "y.key");
    const at = (name: string) => join(root, "d", name);
    const anchor = root;
    expect((await expand(`${root}/d/[user-id].key`, { anchor })).masks).toEqual([at("[user-id].key")]);
    expect((await expand(`${root}/d/[].key`, { anchor })).masks).toEqual([at("[].key")]);
    expect((await expand(`${root}/d/[open*`, { anchor })).masks).toEqual([at("[open.key")]);
    expect((await expand(`${root}/d/[a-c].key`, { anchor })).masks).toEqual([at("b.key")]);
    expect((await expand(`${root}/x[+-9]y.key`, { anchor })).masks).toEqual([nested]);
    expect((await expand(`${root}/x**y.key`, { anchor })).masks).toEqual([nested]);
  });
});
