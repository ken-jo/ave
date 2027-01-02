// windows-permission
// A file search judges folder entries with lookups shared inside one check. The same trees are judged here with live
// lookups and with shared ones: every answer has to be the same.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { registerSourceHostResources, unregisterHostResources } from "../../__tests__/support/source-host-resources.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";

const probe = vi.hoisted(() => ({
  shared: true, floor: "", asked: [] as string[], links: new Map<string, string>(), denied: new Set<string>(),
  onReaddir: undefined as ((path: string) => void) | undefined,
}));

vi.mock("../../shared/local-path-io.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../shared/local-path-io.js")>();
  return { ...actual, withSharedLookups: <T>(fn: () => T): T => probe.shared ? actual.withSharedLookups(fn) : actual.withLocalityDecision(fn) };
});
vi.mock("../../permissions/mxc-runtime-floor.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../permissions/mxc-runtime-floor.js")>(), mxcRuntimeRootFloorPath: () => probe.floor,
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const watch = (name: string, original: (...args: never[]) => unknown) => (...args: unknown[]): unknown => {
    const path = String(args[0]);
    probe.asked.push(`${name} ${path}`);
    if (name === "realpath" && probe.denied.has(path)) throw Object.assign(new Error("EACCES: injected"), { code: "EACCES" });
    const target = probe.links.get(path);
    if (target !== undefined && name === "lstat") return { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false };
    if (target !== undefined && name === "readlink") return target;
    return (original as (...args: unknown[]) => unknown)(...args);
  };
  return {
    ...actual,
    lstatSync: watch("lstat", actual.lstatSync as never), readlinkSync: watch("readlink", actual.readlinkSync as never),
    existsSync: watch("exists", actual.existsSync as never),
    realpathSync: Object.assign(actual.realpathSync.bind(undefined), { native: watch("realpath", actual.realpathSync.native as never) }),
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readdir: (async (...args: Parameters<typeof actual.readdir>) => {
    probe.onReaddir?.(String(args[0]));
    return (actual.readdir as (...args: unknown[]) => unknown)(...args);
  }) as typeof actual.readdir };
});

import { configureHostResources, hostExecutable } from "../../main/host-resources.js";
import { getRuntimeSensitiveKeyPaths, allowKeyMaterialInspection, isSensitivePath } from "../../permissions/sensitive-paths.js";
import { admitLocalPath, admitLocalRoute, localFs, posixRealpath, withLiveLookups, withLocalityDecision, withLookupsSharedOnce, withSharedLookups } from "../../shared/local-path-io.js";
import { createFilePathPolicy, createStageWorkspacesSkip } from "../file-access-policy.js";
import { GlobFilesTool, GrepFilesTool, ListFilesTool } from "../file-tools.js";
import { createInvocationContext } from "../pipeline/invocation-context.js";

const windows = process.platform === "win32";
const savedHome = process.env.AVE_HOME;
let base: string;
let root: string;
let outside: string;
let home: string;

const at = (...names: string[]) => join(root, ...names);
const file = (path: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "needle\n"); };
const link = (target: string, path: string) => { symlinkSync(target, path, windows ? "junction" : "dir"); };

function removeTree(tree: string): void {
  // A recursive removal on Windows follows links that lead nowhere or in a loop, and fails on them.
  for (const folder of [tree, join(tree, "b")]) {
    if (!existsSync(folder)) continue;
    for (const entry of readdirSync(folder, { withFileTypes: true })) if (entry.isSymbolicLink()) unlinkSync(join(folder, entry.name));
  }
  rmSync(tree, { recursive: true, force: true });
}

function buildTree(): void {
  removeTree(root);
  for (const name of ["a/one.ts", "a/deep/two.ts", "b/three.ts", "b/deep/four.ts", ".env", "keys/id_rsa", ".ssh/id_ed25519", "z/last.ts"]) file(at(name));
  link(at("a"), at("to-inside"));
  link(outside, at("to-outside"));
  link(join(outside, ".ssh"), at("to-protected"));
  link(home, at("to-home"));
  link(at("never-made"), at("dangling"));
  link(join(outside, ".ssh", "never-made"), at("to-missing-protected"));
  link(at("loop-b"), at("loop-a"));
  link(at("loop-a"), at("loop-b"));
  link(root, at("b", "up"));
}

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-shared-lookups-")));
  root = join(base, "Project Folder");
  outside = join(base, "outside");
  home = join(base, "home");
  file(join(outside, "plain.ts"));
  file(join(outside, ".ssh", "deep", "id_rsa"));
  for (const name of ["settings.json", "sessions/s1.jsonl", "secrets/token.json", "worktrees/p/r/s/file.ts"]) file(join(home, name));
  process.env.AVE_HOME = home;
});
beforeEach(() => {
  probe.floor = join(base, "runtime-root");
  mkdirSync(probe.floor, { recursive: true });
  probe.links.clear();
  probe.denied.clear();
  probe.onReaddir = undefined;
  buildTree();
});
afterAll(async () => {
  if (savedHome === undefined) delete process.env.AVE_HOME;
  else process.env.AVE_HOME = savedHome;
  removeTree(root);
  removeTree(join(base, "swapped-away"));
  await cleanupTmpDir(base);
});

type Answer = { sensitive: string | null; denied: string | null; skipped: boolean } | string;
const answer = (fn: () => Answer): Answer => {
  try { return fn(); } catch (error) { return `threw ${String(error)}`; }
};
const refused = (given: Answer | undefined) =>
  typeof given !== "object" || given.sensitive !== null || given.denied !== null || given.skipped;

/** The answers for `paths`, each judged alone and then all in one check, as a walk judges a folder's entries. */
function judge(paths: readonly string[], shared: boolean): Record<string, Answer> {
  probe.shared = shared;
  const judgeOne = () => {
    const policy = createFilePathPolicy("read");
    const skip = createStageWorkspacesSkip(root);
    return (path: string) => answer(() => ({ sensitive: policy.sensitive(path), denied: policy.admissionDenied(path), skipped: skip(path) }));
  };
  const alone = Object.fromEntries(paths.map(path => [path, withLocalityDecision(() => judgeOne()(path))]));
  const one = judgeOne();
  const together = withLocalityDecision(() => Object.fromEntries(paths.map(path => [path, one(path)])));
  expect(together).toEqual(alone);
  return together;
}

function sameAnswers(paths: readonly string[]): Record<string, Answer> {
  const live = judge(paths, false);
  expect(judge(paths, true)).toEqual(live);
  return live;
}

function shortNameOf(path: string): string[] {
  const listing = execFileSync("cmd.exe", ["/d", "/c", "dir", "/x", "/a", dirname(path)], { encoding: "utf8", windowsHide: true });
  const line = listing.split(/\r?\n/u).find(candidate => candidate.trimEnd().endsWith(` ${basename(path)}`));
  const name = line === undefined ? undefined : /(\S+~\d+)\s/u.exec(line)?.[1];
  return name === undefined ? [] : [join(dirname(path), name)];
}

describe("file path policy with shared lookups", () => {
  it("answers as with live lookups for links, protected folders, secret files and missing names", () => {
    const open = [at("a"), at("a", "one.ts"), at("b", "deep", "four.ts"), at("to-inside"), at("to-inside", "deep", "two.ts"),
      at("to-outside", "plain.ts"), at("dangling"), at("dangling", "x.ts"), at("loop-a"), at("loop-a", "x.ts"),
      // Nothing is there to read; a write through such a link is refused by the sandbox path check.
      at("to-missing-protected"), at("to-missing-protected", "x.ts"),
      at("b", "up", "a", "one.ts"), at("never", "made.ts"), join(home, "sessions", "s1.jsonl"),
      parse(root).root, join(parse(root).root, "no-such-folder", "x.ts")];
    const closed = [at(".env"), at("keys", "id_rsa"), at(".ssh"), at(".ssh", "id_ed25519"), at("to-protected"),
      at("to-protected", "deep", "id_rsa"), at("to-outside", ".ssh", "deep"), at("b", "up", ".ssh", "id_ed25519"),
      at("to-home", "secrets", "token.json"), join(home, "worktrees", "p", "r"), probe.floor, join(probe.floor, "x")];
    const answers = sameAnswers([...open, ...closed]);
    expect(open.filter(path => refused(answers[path]))).toEqual([]);
    expect(closed.filter(path => !refused(answers[path]))).toEqual([]);
  });

  it("answers as with live lookups when the runtime root does not exist", () => {
    rmSync(probe.floor, { recursive: true, force: true });
    const answers = sameAnswers([at("a", "one.ts"), at(".env"), probe.floor, join(probe.floor, "x"), at("gone", "x.ts")]);
    expect(Object.values(answers).map(refused)).toEqual([false, true, true, true, false]);
  });

  it("answers as with live lookups for a folder that cannot be resolved", () => {
    probe.denied.add(at("b"));
    probe.asked.length = 0;
    const open = [at("b"), at("b", "three.ts"), at("b", "deep", "four.ts"), at("b", "missing.ts"), at("a", "one.ts")];
    const closed = [at("b", ".env"), at("b", ".ssh", "id_rsa")];
    const answers = sameAnswers([...open, ...closed]);
    expect(probe.asked).toContain(`realpath ${at("b")}`);
    expect(open.filter(path => refused(answers[path]))).toEqual([]);
    expect(closed.filter(path => !refused(answers[path]))).toEqual([]);
  });

  it.skipIf(!windows)("answers as with live lookups for other spellings of a Windows path", () => {
    const share = String.raw`\\files.example\share`;
    const upper = (path: string) => path.slice(0, 3) + path.slice(3).toUpperCase();
    probe.links.set(at("to-share"), share);
    const closed = [upper(at(".ssh", "id_ed25519")), upper(at(".env")), upper(join(home, "secrets", "token.json")),
      `\\\\?\\${at(".env")}`, `${at(".env")}::$DATA`, ...shortNameOf(at(".ssh")).map(path => join(path, "id_ed25519"))];
    const open = [upper(at("a", "one.ts")), at("a", "one.ts").replace(/^./u, drive => drive.toLowerCase()),
      ...shortNameOf(root).map(path => join(path, "a", "one.ts"))];
    const network = [share, join(share, "x.ts"), join(share, ".ssh", "id_rsa"), at("to-share"), at("to-share", "x.ts"), at("to-share", ".ssh", "id_rsa")];
    const answers = sameAnswers([...closed, ...open, ...network]);
    expect(closed.filter(path => !refused(answers[path]))).toEqual([]);
    expect(open.filter(path => refused(answers[path]))).toEqual([]);
  });

  it("does not carry the resolved spelling of a link into the next file decision", () => {
    probe.shared = true;
    const policy = createFilePathPolicy("read");
    const candidate = at("to-inside", "one.ts");
    const judge = () => withLocalityDecision(() => {
      policy.sensitive(candidate);
      return policy.admissionDenied(candidate);
    });
    expect(judge()).toBeNull();
    file(join(probe.floor, "one.ts"));
    unlinkSync(at("to-inside"));
    link(probe.floor, at("to-inside"));
    expect(judge()).toBe(probe.floor);
  });

  it("makes each lookup once within a check and again in the next one", () => {
    const policy = createFilePathPolicy("read");
    const check = () => {
      probe.asked = [];
      withLocalityDecision(() => { for (const name of ["one.ts", "deep"]) { policy.sensitive(at("a", name)); policy.admissionDenied(at("a", name)); } });
      return probe.asked;
    };
    probe.shared = true;
    check();
    const asked = check();
    expect(asked.filter((call, index) => asked.indexOf(call) !== index)).toEqual([]);
    expect(asked.some(call => call.endsWith(at("a", "one.ts")))).toBe(true);
    renameSync(at("a"), at("a-before"));
    link(join(outside, ".ssh"), at("a"));
    expect(policy.sensitive(at("a", "deep"))).not.toBeNull();
  });
});

it("keeps shared answers inside one decision and off lookups that have to be live", () => {
  probe.shared = true;
  const path = at("later.ts");
  const there = () => localFs.lstat(admitLocalPath(path)) !== undefined;
  withLocalityDecision(() => {
    expect(withSharedLookups(there)).toBe(false);
    file(path);
    expect(there()).toBe(true);
    withSharedLookups(() => {
      expect(there()).toBe(false);
      expect(withLiveLookups(there)).toBe(true);
    });
  });
  expect(withSharedLookups(there)).toBe(true);
});

it("forgets what one run shared when the run ends", () => {
  const path = at("once.ts");
  const there = () => localFs.lstat(admitLocalPath(path)) !== undefined;
  withLocalityDecision(() => {
    expect(withLookupsSharedOnce(() => {
      const before = there();
      file(path);
      return [before, there()];
    })).toEqual([false, false]);
    expect(there()).toBe(true);
    expect(withLookupsSharedOnce(there)).toBe(true);
    withSharedLookups(() => {
      expect(there()).toBe(true);
      unlinkSync(path);
      // Inside a wider share it answers as that share does.
      expect(withLookupsSharedOnce(there)).toBe(true);
    });
  });
});

it.skipIf(!windows)("looks a protected folder's parent up once per check and sees a change before the next one", () => {
  probe.shared = false;
  const moved = join(outside, "moved-keys", "deep.txt");
  file(moved);
  probe.asked.length = 0;
  expect(isSensitivePath(moved)).toBeNull();
  const parent = `realpath ${home}`.toLowerCase();
  expect(probe.asked.filter(asked => asked.toLowerCase() === parent).length).toBeLessThan(5);
  link(dirname(moved), join(home, "keys"));
  expect(isSensitivePath(moved)).not.toBeNull();
  unlinkSync(join(home, "keys"));
  expect(isSensitivePath(moved)).toBeNull();
});

it.skipIf(!windows)("reads key material on a live walk of its path", () => {
  // Off Windows no walk precedes the opening of the file.
  probe.shared = true;
  const pem = at("certs", "ca.pem");
  file(pem);
  const revoke = allowKeyMaterialInspection((path) => path.endsWith("/certs/ca.pem"));
  try {
    const policy = createFilePathPolicy("read");
    withLocalityDecision(() => {
      expect(policy.sensitive(pem)).toBeNull();
      probe.links.set(at("certs"), String.raw`\\files.example\share`);
      expect(policy.sensitive(pem)).not.toBeNull();
    });
  } finally {
    revoke();
  }
});

it("resolves the configured key file live, as its place is kept for the process", () => {
  probe.shared = true;
  file(at("key-dir", "k"));
  file(join(outside, "key-dir", "k"));
  vi.stubEnv("AVE_SECRET_KEY_FILE", at("key-dir", "k"));
  try {
    withSharedLookups(() => {
      localFs.realpathNative(admitLocalRoute(at("key-dir", "k")).verdict);
      renameSync(at("key-dir"), at("key-dir-before"));
      link(join(outside, "key-dir"), at("key-dir"));
      expect(getRuntimeSensitiveKeyPaths()).toContain(join(outside, "key-dir", "k"));
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

describe("file search with shared lookups", () => {
  const search = async (shared: boolean, prepare?: () => void) => {
    const context = { cwd: root, extraAllowedDirectories: [], metadata: {} };
    const outputs: Record<string, string> = {};
    for (const [name, run] of Object.entries({
      glob: () => new GlobFilesTool().execute({ path: root, pattern: "**/*", limit: 1000 }, context),
      list: () => new ListFilesTool().execute({ path: root, depth: 8, limit: 1000 }, context),
      grep: () => new GrepFilesTool().execute({ path: root, pattern: "needle", limit: 1000, outputMode: "files_with_matches" }, context),
    })) {
      buildTree();
      probe.shared = shared;
      prepare?.();
      const { output, isError } = await run();
      probe.onReaddir = undefined;
      outputs[name] = `${isError ? "error " : ""}${output}`.replaceAll("\\", "/");
    }
    return outputs;
  };

  it("finds and leaves out the same entries", async () => {
    const live = await search(false);
    expect(await search(true)).toEqual(live);
    for (const output of Object.values(live)) {
      expect(output).toContain("a/deep/two.ts");
      expect(output).not.toMatch(/id_rsa|id_ed25519|\.env|token\.json/u);
    }
  });

  it.each([
    ["the folder about to be read", "b/deep", "b/deep"],
    ["a parent of the folder about to be read", "b/deep", "b"],
    ["a folder further on", "a", "b"],
  ])("answers the same when %s becomes a link", async (_name, entered, swapped) => {
    const away = join(base, "swapped-away");
    let swaps = 0;
    const prepare = () => {
      removeTree(away);
      probe.onReaddir = (path) => {
        if (path !== at(entered)) return;
        probe.onReaddir = undefined;
        renameSync(at(swapped), away);
        link(join(outside, ".ssh"), at(swapped));
        swaps++;
      };
    };
    const live = await search(false, prepare);
    expect(await search(true, prepare)).toEqual(live);
    expect(swaps).toBeGreaterThanOrEqual(4);
    expect(`${live.glob}${live.list}`).not.toContain("id_rsa");
  });
});

describe("the app's own script runtime in a write check", () => {
  const scripts = () => join(base, "app", "dist", "skill-scripts");
  const moved = () => join(base, "app", "moved-scripts");
  const judge = (paths: string[]) => withLocalityDecision(() => paths.map(path => isSensitivePath(path, "write")));
  beforeEach(() => {
    rmSync(join(base, "app"), { recursive: true, force: true });
    for (const folder of [join(base, "app", "resources"), scripts(), moved()]) mkdirSync(folder, { recursive: true });
    configureHostResources({ resourcePath: join(base, "app", "resources"), isPackaged: false });
  });
  afterAll(() => registerSourceHostResources());

  it("is resolved once for all paths of one decision", () => {
    const lookups = (paths: string[]) => {
      judge([at("warm.ts")]);
      probe.asked = [];
      expect(judge(paths)).toEqual(paths.map(() => null));
      return probe.asked.filter(call => call === `realpath ${scripts()}` || call === `realpath ${hostExecutable()}`).length;
    };
    const one = lookups([at("n0.ts")]);
    expect(one).toBeGreaterThan(0);
    expect(lookups(Array.from({ length: 8 }, (_, index) => at(`n${index}.ts`)))).toBe(one);
  });

  it("is resolved again by the next decision", () => {
    expect(judge([join(moved(), "x.mjs")])).toEqual([null]);
    rmSync(scripts(), { recursive: true });
    link(moved(), scripts());
    expect(judge([join(moved(), "x.mjs")])).toEqual(["host-script-resources"]);
  });
});

describe("folders of a tool call with shared lookups", () => {
  // The write check resolves the app's own script runtime again for every path, outside the shared lookups counted here.
  let restoreResources: () => void;
  beforeAll(async () => { restoreResources = await unregisterHostResources(); });
  afterAll(() => restoreResources());

  const folders = (shared: boolean) => {
    probe.shared = shared;
    probe.asked = [];
    const additionalDirectories = ["a", "to-inside", "to-outside", "to-protected", "to-home", "dangling", "loop-a", ".ssh", "never-made"].map(name => at(name)).concat(join(home, "secrets"));
    const { allowedScope, runtimeAllowedDirectories } = createInvocationContext({ additionalDirectories, trustOrigin: "user-keyboard" }, root, "call");
    return { answer: { allowedScope, runtimeAllowedDirectories }, asked: probe.asked };
  };

  it("allows the same folders as with live lookups, and resolves each path once", () => {
    const live = folders(false);
    const shared = folders(true);
    expect(shared.answer).toEqual(live.answer);
    expect(shared.answer.runtimeAllowedDirectories.join("\n")).not.toContain("secrets");
    const resolved = shared.asked.filter(call => call.startsWith("realpath "));
    expect(resolved.length).toBeGreaterThan(0);
    expect(new Set(resolved).size).toBe(resolved.length);
  });

  it("looks again for the next tool call", () => {
    const before = folders(true).answer;
    unlinkSync(at("to-inside"));
    link(join(outside, ".ssh"), at("to-inside"));
    expect(folders(true).answer).toEqual(folders(false).answer);
    renameSync(at("a"), at("moved"));
    link(outside, at("a"));
    const after = folders(true).answer;
    expect(after).toEqual(folders(false).answer);
    expect(after).not.toEqual(before);
  });
});

describe.runIf(process.platform !== "win32")("realpath readings of one shared decision", () => {
  const resolved = (path: string): string => {
    try { return posixRealpath(path); }
    catch (error) { return (error as NodeJS.ErrnoException).code ?? "unknown"; }
  };

  it("reads a path once, takes an absent folder's answer for what is below it, and reads again in the next decision", () => {
    probe.shared = true;
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-shared-realpath-")));
    try {
      mkdirSync(join(root, "one"));
      mkdirSync(join(root, "two"));
      writeFileSync(join(root, "file"), "");
      symlinkSync(join(root, "one"), join(root, "link"));
      const paths = ["link", "gone", "gone/a/b", "gone-too", "file", "file/below"].map(name => join(root, name));
      withSharedLookups(() => {
        const first = paths.map(resolved);
        expect(first).toEqual([join(root, "one"), "ENOENT", "ENOENT", "ENOENT", join(root, "file"), "ENOTDIR"]);
        rmSync(join(root, "link"));
        symlinkSync(join(root, "two"), join(root, "link"));
        mkdirSync(join(root, "gone/a/b"), { recursive: true });
        expect(paths.map(resolved)).toEqual(first);
        // Never read before, yet below a folder this decision found absent.
        expect(resolved(join(root, "gone/a"))).toBe("ENOENT");
      });
      for (const read of [() => paths.map(resolved), () => withSharedLookups(() => paths.map(resolved))]) {
        expect(read().slice(0, 3)).toEqual([join(root, "two"), join(root, "gone"), join(root, "gone/a/b")]);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
