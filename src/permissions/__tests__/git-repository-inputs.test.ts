import { stabilizeFixtureAncestorStats } from "../../__tests__/support/fixture-ancestor-stats.js";
import * as fs from "node:fs";
import * as childProcess from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";

import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import * as windowsPathFacts from "../../shared/windows-path-facts.js";
import { gitReadOnlyEnvironment } from "../rules/git-readonly-argv.js";
import { inspectGitRepository } from "../rules/git-repository-inputs.js";
import { windowsHandleMetadata } from "../../shared/verified-file-identity.js";

withSourceHostResources();

vi.mock("../../shared/sync-process.js", async () => (await import("../../__tests__/support/node-sync-process.js")).nodeSyncProcess());
vi.mock("node:child_process", { spy: true });
vi.mock("node:fs", { spy: true });
vi.mock("../../shared/windows-path-facts.js", { spy: true });

const nativeFs = await vi.importActual<typeof import("node:fs")>("node:fs");
const ORIGINAL_PLATFORM = process.platform;
const CHILD_ENTRY_POINTS = ["exec", "execSync", "execFile", "execFileSync", "spawn", "spawnSync", "fork"] as const;
const ORDINARY_CONFIG = "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n[remote \"origin\"]\n\turl = https://example.invalid/repository.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch \"main\"]\n\tremote = origin\n\tmerge = refs/heads/main\n";
let root: string;
let cwd: string;

beforeEach(() => {
  vi.mocked(fs.openSync).mockImplementation(nativeFs.openSync);
  vi.mocked(fs.readSync).mockImplementation(nativeFs.readSync);
  vi.mocked(fs.fstatSync).mockImplementation(nativeFs.fstatSync);
  vi.mocked(fs.lstatSync).mockImplementation(nativeFs.lstatSync);
  root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "git-inputs-")));
  stabilizeFixtureAncestorStats(root);
  cwd = join(root, "workspace");
  fs.mkdirSync(join(cwd, ".git", "objects", "info"), { recursive: true });
  fs.mkdirSync(join(cwd, ".git", "refs", "heads"), { recursive: true });
  fs.writeFileSync(join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(join(cwd, ".git", "config"), ORDINARY_CONFIG);
  // Platform simulations must never launch the native metadata helper.
  vi.mocked(windowsPathFacts.pinWindowsPaths).mockImplementation(paths => paths.map(path => ({
    exists: true, canonical: path, volumeSerial: "0x0000000000000001", fileId: "0x00000000000000000000000000000001",
    volumeSerialNumber: "0x0000000000000001", fileIndex: "0x0000000000000001", changeTime: "0x0000000000000001",
    attributes: 0, reparseTag: 0, reparseTarget: null, directory: fs.lstatSync(path).isDirectory(), ancestors: [],
  })));
  vi.mocked(windowsPathFacts.pinWindowsPaths).mockClear();
  for (const entry of CHILD_ENTRY_POINTS) vi.mocked(childProcess[entry]).mockClear();
});

afterEach(() => {
  setProcessPlatform(ORIGINAL_PLATFORM);
  for (const entry of CHILD_ENTRY_POINTS) expect(childProcess[entry]).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.mocked(fs.lstatSync).mockImplementation(nativeFs.lstatSync);
  fs.rmSync(root, { recursive: true, force: true });
});

function configure(text: string): void {
  fs.writeFileSync(join(cwd, ".git", "config"), text);
}

function freezeFileMetadata(path: string): void {
  const fixedStat = nativeFs.lstatSync(path, { bigint: true });
  const readStat = vi.mocked(fs.lstatSync).getMockImplementation()!;
  vi.mocked(fs.lstatSync).mockImplementation(((candidate, options) =>
    candidate === path && options?.bigint === true ? fixedStat : readStat(candidate, options)) as typeof fs.lstatSync);
  vi.mocked(fs.fstatSync).mockImplementation(((descriptor, options) => {
    const stat = nativeFs.fstatSync(descriptor, options);
    return options?.bigint === true && stat.ino === fixedStat.ino && stat.dev === fixedStat.dev ? fixedStat : stat;
  }) as typeof fs.fstatSync);
}

function waitForFixtureTimestampAdvance(): void {
  const probeDirectory = join(root, "timestamp-probe");
  let probe = join(probeDirectory, "entry");
  let movedProbe = join(probeDirectory, "moved-entry");
  nativeFs.mkdirSync(probeDirectory);
  nativeFs.mkdirSync(probe);
  const fixtureStats = [root, cwd].map(path => nativeFs.lstatSync(path, { bigint: true }));
  const maxRenames = 1_000;
  for (let attempt = 0; attempt < maxRenames; attempt++) {
    nativeFs.renameSync(probe, movedProbe);
    [probe, movedProbe] = [movedProbe, probe];
    const { ctimeNs } = nativeFs.lstatSync(probe, { bigint: true });
    if (fixtureStats.every(stat => ctimeNs > stat.mtimeNs && ctimeNs > stat.ctimeNs)) return;
  }
  throw new Error(`Fixture timestamps did not advance after ${maxRenames} probe renames`);
}

describe("checked repository metadata inputs", () => {
  it("captures stable metadata evidence without depending on access timestamps", () => {
    const first = inspectGitRepository(cwd);
    expect(first).not.toBeNull();
    expect(first).toMatchObject({ stateFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
    fs.readFileSync(join(cwd, ".git", "HEAD"));
    expect(inspectGitRepository(cwd)).toEqual(first);
  });

  it("changes evidence conservatively when unrelated workspace entries change", () => {
    // Only the workspace directory's own stat carries this change. Windows reports
    // directory size 0 and one link, so the signal is mtime/ctime alone, and the
    // fixture's mkdir of .git may share their timestamp tick.
    waitForFixtureTimestampAdvance();
    const first = inspectGitRepository(cwd);
    expect(first).not.toBeNull();
    fs.mkdirSync(join(cwd, "ordinary-directory"));
    fs.writeFileSync(join(cwd, "ordinary-output"), "temporary output");
    const second = inspectGitRepository(cwd);
    expect(second).not.toBeNull();
    expect(second!.stateFingerprint).not.toBe(first!.stateFingerprint);
  });

  it("changes evidence after the workspace root is renamed and restored", () => {
    waitForFixtureTimestampAdvance();
    const first = inspectGitRepository(cwd);
    expect(first).not.toBeNull();
    const moved = join(root, "detached-workspace");
    fs.renameSync(cwd, moved);
    fs.renameSync(moved, cwd);
    const second = inspectGitRepository(cwd);
    expect(second).not.toBeNull();
    expect(second!.stateFingerprint).not.toBe(first!.stateFingerprint);
  });

  it("changes evidence after a physical ancestor is renamed and restored", () => {
    waitForFixtureTimestampAdvance();
    const first = inspectGitRepository(cwd);
    expect(first).not.toBeNull();
    const moved = root + "-detached";
    fs.renameSync(root, moved);
    fs.renameSync(moved, root);
    const second = inspectGitRepository(cwd);
    expect(second).not.toBeNull();
    expect(second!.stateFingerprint).not.toBe(first!.stateFingerprint);
  });

  it("cannot distinguish unrelated workspace entry changes with unchanged directory metadata", () => {
    // Windows directory size and link count are static, so a same-tick change is invisible.
    // Worktree entries are not inputs to the admitted read-only commands.
    freezeFileMetadata(cwd);
    const firstFingerprint = inspectGitRepository(cwd)?.stateFingerprint;
    expect(firstFingerprint).toBeDefined();
    fs.mkdirSync(join(cwd, "ordinary-directory"));
    fs.writeFileSync(join(cwd, "ordinary-output"), "temporary output");
    expect(inspectGitRepository(cwd)?.stateFingerprint).toBe(firstFingerprint);
  });

  it("cannot distinguish a same-object rename and restore with unchanged timestamps", () => {
    freezeFileMetadata(cwd);
    freezeFileMetadata(root);
    const firstFingerprint = inspectGitRepository(cwd)?.stateFingerprint;
    expect(firstFingerprint).toBeDefined();
    const moved = join(root, "detached-workspace");
    fs.renameSync(cwd, moved);
    fs.renameSync(moved, cwd);
    expect(inspectGitRepository(cwd)?.stateFingerprint).toBe(firstFingerprint);
  });

  it("bounds physical ancestor depth", () => {
    const deeplyNested = join(cwd, ...Array.from({ length: 33 }, () => "nested"));
    fs.mkdirSync(join(deeplyNested, ".git"), { recursive: true });
    expect(inspectGitRepository(deeplyNested)).toBeNull();
  });

  it.each([
    ["a new file", () => fs.writeFileSync(join(cwd, ".git", "refs", "heads", "new"), "a".repeat(40) + "\n")],
    ["a changed HEAD", () => fs.writeFileSync(join(cwd, ".git", "HEAD"), "ref: refs/heads/next\n")],
    ["a changed config", () => configure(ORDINARY_CONFIG + "[core]\nfilemode = false\n")],
    ["a changed index", () => fs.writeFileSync(join(cwd, ".git", "index"), "synthetic index")],
    ["a removed file", () => fs.unlinkSync(join(cwd, ".git", "HEAD"))],
    ["a new directory", () => fs.mkdirSync(join(cwd, ".git", "additional"))],
  ] as const)("changes evidence for %s", (_name, change) => {
    const first = inspectGitRepository(cwd);
    expect(first).not.toBeNull();
    change();
    const second = inspectGitRepository(cwd);
    expect(second).not.toBeNull();
    expect(second!.stateFingerprint).not.toBe(first!.stateFingerprint);
  });

  it("changes evidence for an observed metadata mode change", () => {
    const readStat = vi.mocked(fs.lstatSync).getMockImplementation()!;
    const head = nativeFs.lstatSync(join(cwd, ".git", "HEAD"), { bigint: true });
    let mode = 0o100644n;
    vi.mocked(fs.fstatSync).mockImplementation(((descriptor, options) => {
      const stat = nativeFs.fstatSync(descriptor, options);
      return options?.bigint === true && stat.ino === head.ino && stat.dev === head.dev
        ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { mode }) : stat;
    }) as typeof fs.fstatSync);
    vi.mocked(fs.lstatSync).mockImplementation(((path, options) => {
      const stat = readStat(path, options);
      if (path === join(cwd, ".git", "HEAD") && options?.bigint === true) {
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { mode });
      }
      return stat;
    }) as typeof fs.lstatSync);
    const first = inspectGitRepository(cwd);
    expect(first).not.toBeNull();
    mode = 0o100600n;
    const second = inspectGitRepository(cwd);
    expect(second).not.toBeNull();
    expect(second!.stateFingerprint).not.toBe(first!.stateFingerprint);
  });

  it.each([
    ["HEAD", "ref: refs/heads/main\n", "ref: refs/heads/next\n"],
    ["ORIG_HEAD", "a".repeat(40) + "\n", "b".repeat(40) + "\n"],
    ...["AUTO_MERGE", "BISECT_EXPECTED_REV", "NOTES_MERGE_PARTIAL", "NOTES_MERGE_REF", "MERGE_AUTOSTASH",
      "info/attributes", "info/exclude", "info/sparse-checkout", "objects/info/packs",
      "objects/info/commit-graphs/commit-graph-chain", "BISECT_START", "rebase-merge/head-name",
      "rebase-merge/onto", "rebase-apply/head-name", "rebase-apply/onto"].map(path =>
      [path, "a".repeat(40) + "\n", "b".repeat(40) + "\n"]),
    ["refs/heads/main", "a".repeat(40) + "\n", "b".repeat(40) + "\n"],
    ["packed-refs", "a".repeat(40) + " refs/heads/main\n", "b".repeat(40) + " refs/heads/main\n"],
    ["shallow", "a".repeat(40) + "\n", "b".repeat(40) + "\n"],
    ["info/grafts", "a".repeat(40) + "\n", "b".repeat(40) + "\n"],
    ["config", "[core]\nbare = false\n", "[core]\nbare = true \n"],
    ["config.worktree", "[core]\nbare = false\n", "[core]\nbare = true \n"],
  ])("changes content evidence for %s with identical metadata", (relative, before, after) => {
    const path = join(cwd, ".git", relative);
    fs.mkdirSync(dirname(path), { recursive: true });
    fs.writeFileSync(path, before);
    freezeFileMetadata(path);
    const first = inspectGitRepository(cwd);
    expect(first).not.toBeNull();
    expect(Buffer.byteLength(after)).toBe(Buffer.byteLength(before));
    fs.writeFileSync(path, after);
    const second = inspectGitRepository(cwd);
    expect(second).not.toBeNull();
    expect(second!.stateFingerprint).not.toBe(first!.stateFingerprint);
  });

  it("streams large packed refs and detects same-size changes with identical metadata", () => {
    const path = join(cwd, ".git", "packed-refs");
    const contents = Buffer.from(Array.from({ length: 36000 }, (_, index) =>
      `${"a".repeat(40)} refs/tags/tag-${String(index).padStart(6, "0")}\n`).join(""));
    expect(contents.length).toBeGreaterThan(2 * 1024 * 1024);
    fs.writeFileSync(path, contents);
    freezeFileMetadata(path);
    vi.mocked(fs.readSync).mockClear();
    const first = inspectGitRepository(cwd);
    expect(first).not.toBeNull();
    contents[0] = "b".charCodeAt(0);
    fs.writeFileSync(path, contents);
    const second = inspectGitRepository(cwd);
    expect(second).not.toBeNull();
    expect(second!.stateFingerprint).not.toBe(first!.stateFingerprint);
    const reads = vi.mocked(fs.readSync).mock.calls;
    expect(reads.length).toBeGreaterThan(2);
    for (const [, buffer] of reads) expect(buffer.byteLength).toBe(64 * 1024);
  });

  it("bounds each control file without reading oversized contents", () => {
    const path = join(cwd, ".git", "packed-refs");
    fs.writeFileSync(path, "#".repeat(8 * 1024 * 1024));
    expect(inspectGitRepository(cwd)).not.toBeNull();
    fs.appendFileSync(path, "#");
    const oversizedStat = nativeFs.lstatSync(path, { bigint: true });
    let readOversized = false;
    vi.mocked(fs.readSync).mockImplementation((...args: Parameters<typeof fs.readSync>) => {
      const stat = nativeFs.fstatSync(args[0], { bigint: true });
      if (stat.dev === oversizedStat.dev && stat.ino === oversizedStat.ino) readOversized = true;
      return nativeFs.readSync(...args);
    });
    expect(inspectGitRepository(cwd)).toBeNull();
    expect(readOversized).toBe(false);
  });

  it("bounds aggregate control bytes including configuration", () => {
    const used = Buffer.byteLength(ORDINARY_CONFIG) + Buffer.byteLength("ref: refs/heads/main\n");
    fs.writeFileSync(join(cwd, ".git", "refs", "heads", "first"), Buffer.alloc(8 * 1024 * 1024));
    const last = join(cwd, ".git", "refs", "heads", "last");
    fs.writeFileSync(last, Buffer.alloc(8 * 1024 * 1024 - used));
    expect(inspectGitRepository(cwd)).not.toBeNull();
    fs.appendFileSync(last, "x");
    expect(inspectGitRepository(cwd)).toBeNull();
  });

  it("keeps large unconsumed metadata identity-only without opening it", () => {
    const paths = ["index", "sharedindex.abc", "objects/pack/data.pack", "logs/HEAD",
      "rr-cache/conflict/preimage", "rr-cache/conflict/postimage", "editor/cache/index.bin",
      "modules/x/objects/pack/data.pack", "modules/x/index", "objects/info/commit-graph"];
    for (const relative of paths) {
      const path = join(cwd, ".git", relative);
      fs.mkdirSync(dirname(path), { recursive: true });
      // Every unconsumed file exceeds the content cap without building large buffers.
      fs.writeFileSync(path, "");
      fs.truncateSync(path, 8 * 1024 * 1024 + 1);
    }
    vi.mocked(fs.openSync).mockClear();
    expect(inspectGitRepository(cwd)).not.toBeNull();
    const opened = vi.mocked(fs.openSync).mock.calls.map(([path]) => path);
    for (const relative of paths) {
      expect(opened).not.toContain(join(cwd, ".git", relative));
    }
  });

  it("uses only identity evidence for nested repository configuration", () => {
    const path = join(cwd, ".git", "modules", "x", "config");
    fs.mkdirSync(dirname(path), { recursive: true });
    // Nested config is neither parsed nor hashed by the parent command.
    fs.writeFileSync(path, "[include]\npath = /outside\n");
    const fixedStat = nativeFs.lstatSync(path, { bigint: true });
    const readStat = vi.mocked(fs.lstatSync).getMockImplementation()!;
    let mode = fixedStat.mode;
    vi.mocked(fs.lstatSync).mockImplementation(((candidate, options) =>
      candidate === path && options?.bigint === true
        ? Object.assign(Object.create(Object.getPrototypeOf(fixedStat)), fixedStat, { mode })
        : readStat(candidate, options)) as typeof fs.lstatSync);
    vi.mocked(fs.openSync).mockClear();
    const first = inspectGitRepository(cwd);
    expect(first).not.toBeNull();
    expect(vi.mocked(fs.openSync).mock.calls.map(([opened]) => opened)).not.toContain(path);
    fs.writeFileSync(path, "[include]\npath = /changed\n");
    vi.mocked(fs.openSync).mockClear();
    expect(inspectGitRepository(cwd)).toEqual(first);
    mode ^= 0o100n;
    const second = inspectGitRepository(cwd);
    expect(second).not.toBeNull();
    expect(second!.stateFingerprint).not.toBe(first!.stateFingerprint);
    expect(vi.mocked(fs.openSync).mock.calls.map(([opened]) => opened)).not.toContain(path);
  });

  it("changes evidence when packed refs change type", () => {
    fs.writeFileSync(join(cwd, ".git", "packed-refs"), "# pack-refs with: peeled\n");
    const first = inspectGitRepository(cwd);
    expect(first).not.toBeNull();
    fs.unlinkSync(join(cwd, ".git", "packed-refs"));
    fs.mkdirSync(join(cwd, ".git", "packed-refs"));
    expect(inspectGitRepository(cwd)?.stateFingerprint).not.toBe(first!.stateFingerprint);
  });

  it("changes evidence for an equal-content replacement of the metadata root", () => {
    const first = inspectGitRepository(cwd);
    expect(first).not.toBeNull();
    const previous = join(cwd, "previous-metadata");
    fs.renameSync(join(cwd, ".git"), previous);
    fs.cpSync(previous, join(cwd, ".git"), { recursive: true });
    const second = inspectGitRepository(cwd);
    expect(second).not.toBeNull();
    expect(second!.stateFingerprint).not.toBe(first!.stateFingerprint);
  });

  it("rejects a config replacement between path inspection and open", () => {
    vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      if (args[0] === join(cwd, ".git", "config")) {
        nativeFs.renameSync(args[0], join(cwd, ".git", "old-config"));
        nativeFs.writeFileSync(args[0], ORDINARY_CONFIG);
      }
      return nativeFs.openSync(...args);
    });
    expect(inspectGitRepository(cwd)).toBeNull();
  });

  it.each(["chunk", "EOF"])("rejects a config mutation after reading a descriptor %s", phase => {
    const configPath = join(cwd, ".git", "config");
    const configStat = nativeFs.lstatSync(configPath, { bigint: true });
    let changed = false;
    vi.spyOn(fs, "readSync").mockImplementation((...args: Parameters<typeof fs.readSync>) => {
      const result = nativeFs.readSync(...args);
      const stat = nativeFs.fstatSync(args[0], { bigint: true });
      // Directory enumeration can read another control file before configuration.
      if (!changed && stat.dev === configStat.dev && stat.ino === configStat.ino
        && (phase === "chunk" ? result > 0 : result === 0)) {
        changed = true;
        nativeFs.appendFileSync(configPath, "# mutation\n");
      }
      return result;
    });
    expect(inspectGitRepository(cwd)).toBeNull();
    expect(changed).toBe(true);
    expect(nativeFs.readFileSync(configPath, "utf8")).toBe(`${ORDINARY_CONFIG}# mutation\n`);
  });

  it.each(["darwin", "linux", "win32"] as const)("accepts ordinary metadata with a fixed file backend on %s", platform => {
    setProcessPlatform(platform);
    expect(inspectGitRepository(cwd)).toEqual({ gitDirectory: join(cwd, ".git"), workTree: cwd, referenceBackend: "files", statusSupported: true, remoteListingSupported: true, stateFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
    if (platform === "win32") {
      // The cwd pin carries every ancestor component; each metadata directory pins its children in one batch.
      const metadata = join(cwd, ".git");
      const batches = vi.mocked(windowsPathFacts.pinWindowsPaths).mock.calls.map(([paths]) => [...paths].sort().join("|"));
      expect(batches.slice(0, 2)).toEqual([cwd, metadata]);
      expect(batches.slice(2).sort()).toEqual([
        [join(metadata, "HEAD"), join(metadata, "config"), join(metadata, "objects"), join(metadata, "refs")].sort().join("|"),
        join(metadata, "objects", "info"), join(metadata, "refs", "heads"),
      ].sort());
    } else expect(windowsPathFacts.pinWindowsPaths).not.toHaveBeenCalled();
  });

  it.each(["relative", "", "invalid\0cwd"])("refuses unsupported root spelling %j", path => {
    expect(inspectGitRepository(path)).toBeNull();
  });

  it("refuses a shared repository spelling before passing it to the Windows helper", () => {
    setProcessPlatform("win32");
    const remote = "\\\\fixture-server\\fixture-share\\work";
    vi.mocked(windowsPathFacts.pinWindowsPaths).mockReturnValue([]);
    expect(inspectGitRepository(remote)).toBeNull();
    expect(windowsPathFacts.pinWindowsPaths).not.toHaveBeenCalled();
  });

  it("does not discover a repository in an ancestor", () => {
    const nested = join(cwd, "nested");
    fs.mkdirSync(nested);
    expect(inspectGitRepository(nested)).toBeNull();
  });

  it("refuses metadata pointer files", () => {
    fs.rmSync(join(cwd, ".git"), { recursive: true });
    fs.writeFileSync(join(cwd, ".git"), `gitdir: ${root}\n`);
    expect(inspectGitRepository(cwd)).toBeNull();
  });

  it.each(["commondir", "objects/info/commondir", "refs/heads/COMMONDIR", "objects/info/alternates", "objects/info/http-alternates"])("refuses metadata routing through %s", relative => {
    fs.writeFileSync(join(cwd, ".git", relative), root);
    expect(inspectGitRepository(cwd)).toBeNull();
  });

  function registerLinkedWorktree(): { admin: string; checkout: string; common: string } {
    const common = join(cwd, ".git");
    const admin = join(common, "worktrees", "linked");
    const checkout = join(root, "outside-checkout");
    fs.mkdirSync(admin, { recursive: true });
    fs.mkdirSync(checkout);
    fs.writeFileSync(join(checkout, ".git"), `gitdir: ${admin}\n`);
    fs.writeFileSync(join(admin, "gitdir"), `${join(checkout, ".git")}\n`);
    fs.writeFileSync(join(admin, "commondir"), "../..\n");
    fs.writeFileSync(join(admin, "HEAD"), "ref: refs/heads/main\n");
    return { admin, checkout, common };
  }

  it.each(["../..", "../..\n"])("pins a registration with commondir %j and never follows its backlink for the main checkout", contents => {
    const { admin, checkout } = registerLinkedWorktree();
    fs.writeFileSync(join(admin, "commondir"), contents);
    fs.renameSync(checkout, join(root, "moved-checkout"));
    expect(inspectGitRepository(cwd)).toMatchObject({ gitDirectory: join(cwd, ".git"), hasWorktreeAdministration: true });
  });

  it.each(["..", "../../..", "../..\r\n", "../..\n\n", "absolute"])("refuses a registration with commondir %j", contents => {
    const { admin, common } = registerLinkedWorktree();
    fs.writeFileSync(join(admin, "commondir"), contents === "absolute" ? common : contents);
    expect(inspectGitRepository(cwd)).toBeNull();
  });

  it("refuses commondir below a registration's direct children", () => {
    const { admin } = registerLinkedWorktree();
    fs.mkdirSync(join(admin, "nested"));
    fs.writeFileSync(join(admin, "nested", "commondir"), "../..");
    expect(inspectGitRepository(cwd)).toBeNull();
  });

  it("refuses a linked registration directory", () => {
    const { admin } = registerLinkedWorktree();
    const moved = join(root, "moved-admin");
    fs.renameSync(admin, moved);
    fs.symlinkSync(moved, admin, "junction");
    expect(inspectGitRepository(cwd)).toBeNull();
  });

  it("refuses a hard-linked registration file", () => {
    const { admin } = registerLinkedWorktree();
    fs.linkSync(join(admin, "gitdir"), join(root, "backlink-alias"));
    expect(inspectGitRepository(cwd)).toBeNull();
  });

  it("admits an empty two-link Ave marker at a registration's ave.id slot", () => {
    // A Windows marker is bound to its pin identity, so the simulated pin reports each object's real FILE_ID_INFO.
    const simulatedPin = vi.mocked(windowsPathFacts.pinWindowsPaths).getMockImplementation();
    if (process.platform === "win32" && simulatedPin !== undefined) {
      vi.mocked(windowsPathFacts.pinWindowsPaths).mockImplementation(paths => simulatedPin(paths).map((row, index) => {
        const path = paths[index];
        const handle = path === undefined ? undefined : windowsHandleMetadata(path);
        return handle === undefined ? row : { ...row, volumeSerial: handle.volumeSerial, fileId: handle.fileId };
      }));
    }
    const { admin, checkout } = registerLinkedWorktree();
    fs.writeFileSync(join(admin, "ave.id"), "");
    fs.linkSync(join(admin, "ave.id"), join(root, "marker-pin"));
    const before = inspectGitRepository(checkout);
    expect(before).toMatchObject({ gitDirectory: admin, workTree: checkout });
    expect(inspectGitRepository(cwd)).toMatchObject({ hasWorktreeAdministration: true });
    fs.appendFileSync(join(root, "marker-pin"), "x");
    expect(inspectGitRepository(checkout)).toBeNull();
  });

  it.each(["three links", "upper-case name", "nested slot", "metadata root slot", "junction"])("refuses an Ave marker with %s", variant => {
    const { admin } = registerLinkedWorktree();
    const slot = variant === "upper-case name" ? join(admin, "AVE.ID") : variant === "nested slot" ? join(admin, "logs", "ave.id")
      : variant === "metadata root slot" ? join(cwd, ".git", "ave.id") : join(admin, "ave.id");
    fs.mkdirSync(dirname(slot), { recursive: true });
    if (variant === "junction") {
      fs.mkdirSync(join(root, "marker-target"));
      fs.symlinkSync(join(root, "marker-target"), slot, "junction");
    } else {
      fs.writeFileSync(slot, "");
      fs.linkSync(slot, join(root, "marker-pin"));
      if (variant === "three links") fs.linkSync(slot, join(root, "marker-third"));
    }
    expect(inspectGitRepository(cwd)).toBeNull();
  });

  it("binds a valid linked checkout to both inspected git directories", () => {
    const { admin, checkout, common } = registerLinkedWorktree();
    const repository = inspectGitRepository(checkout);
    expect(repository).toMatchObject({ gitDirectory: admin, workTree: checkout, commonDirectory: common });
    if (repository === null) throw new Error("Expected verified linked metadata");
    expect(gitReadOnlyEnvironment({ git_common_dir: "ignored" }, repository, join(root, "absent-index"))).toMatchObject({
      GIT_DIR: admin, GIT_COMMON_DIR: common, GIT_WORK_TREE: checkout,
    });
  });

  it.each(["foreign common", "linked common", "bad backlink", "oversize gitfile"])("refuses a linked checkout with %s", defect => {
    const { admin, checkout } = registerLinkedWorktree();
    const commonPointer = join(admin, "commondir");
    if (defect === "foreign common") fs.writeFileSync(commonPointer, root);
    if (defect === "linked common") {
      const outside = join(root, "common-pointer");
      fs.renameSync(commonPointer, outside);
      // Use a junction so the fixture can run without symlink privileges.
      fs.mkdirSync(join(root, "outside-directory"));
      fs.symlinkSync(join(root, "outside-directory"), commonPointer, "junction");
    }
    if (defect === "bad backlink") fs.writeFileSync(join(admin, "gitdir"), join(cwd, ".git"));
    if (defect === "oversize gitfile") fs.appendFileSync(join(checkout, ".git"), " ".repeat(4096));
    expect(inspectGitRepository(checkout)).toBeNull();
  });

  it.each(["", "config", "objects", "objects/info/linked", "refs/heads/linked", "hooks/linked"])("refuses metadata symbolic links at %j", relative => {
    const target = join(root, "outside");
    fs.mkdirSync(target);
    const path = join(cwd, ".git", relative);
    fs.rmSync(path, { recursive: true, force: true });
    fs.mkdirSync(dirname(path), { recursive: true });
    fs.symlinkSync(target, path, "junction");
    expect(inspectGitRepository(cwd)).toBeNull();
  });

  it("refuses hard-linked metadata files", () => {
    fs.linkSync(join(cwd, ".git", "HEAD"), join(root, "head-alias"));
    expect(inspectGitRepository(cwd)).toBeNull();
  });

  it("refuses special metadata entries without opening them", () => {
    vi.spyOn(fs, "lstatSync").mockImplementation((...args: Parameters<typeof fs.lstatSync>) => {
      if (args[0] === join(cwd, ".git", "HEAD")) return { isSymbolicLink: () => false, isFile: () => false, isDirectory: () => false } as fs.Stats;
      return nativeFs.lstatSync(...args);
    });
    expect(inspectGitRepository(cwd)).toBeNull();
  });

  it.each(["cwd", "metadata", "ancestor", "unknown-tag"])("refuses non-following reparse evidence at %s", location => {
    setProcessPlatform("win32");
    const ordinaryPin = vi.mocked(windowsPathFacts.pinWindowsPaths).getMockImplementation()!;
    vi.mocked(windowsPathFacts.pinWindowsPaths).mockImplementation(paths => ordinaryPin(paths).map((row, index) => {
      if (location === "cwd" && paths[index] !== cwd || location !== "cwd" && paths[index] !== join(cwd, ".git")) return row;
      const reparse = { ...row, attributes: 0x400, reparseTag: location === "unknown-tag" ? 0xa0000042 : 0xa0000003 };
      return location === "ancestor" ? { ...row, ancestors: [reparse] } : reparse;
    }));
    expect(inspectGitRepository(cwd)).toBeNull();
    expect(windowsPathFacts.admitWindowsReparse).toHaveBeenCalledWith(expect.anything(), "evidence");
  });

  it("refuses missing native evidence", () => {
    setProcessPlatform("win32");
    vi.mocked(windowsPathFacts.pinWindowsPaths).mockReturnValue([]);
    expect(inspectGitRepository(cwd)).toBeNull();
  });

  it.each([["a first-level child", ["config"]], ["a nested child", ["refs", "heads"]]] as const)("refuses a reparse row for %s in a child batch", (_name, relative) => {
    setProcessPlatform("win32");
    const target = join(cwd, ".git", ...relative);
    const ordinaryPin = vi.mocked(windowsPathFacts.pinWindowsPaths).getMockImplementation()!;
    vi.mocked(windowsPathFacts.pinWindowsPaths).mockImplementation(paths => ordinaryPin(paths).map((row, index) =>
      paths[index] === target ? { ...row, attributes: 0x400, reparseTag: 0xa000000c } : row));
    expect(inspectGitRepository(cwd)).toBeNull();
    expect(vi.mocked(windowsPathFacts.pinWindowsPaths).mock.calls.some(([paths]) => paths.length > 0 && paths.includes(target))).toBe(true);
  });

  it("refuses a child batch answered with fewer rows than requested", () => {
    setProcessPlatform("win32");
    const ordinaryPin = vi.mocked(windowsPathFacts.pinWindowsPaths).getMockImplementation()!;
    vi.mocked(windowsPathFacts.pinWindowsPaths).mockImplementation(paths => ordinaryPin(paths).slice(paths.length > 1 ? 1 : 0));
    expect(inspectGitRepository(cwd)).toBeNull();
  });

  it("splits a child batch that would exceed the helper command line", () => {
    setProcessPlatform("win32");
    const heads = join(cwd, ".git", "refs", "heads");
    const names = Array.from({ length: 160 }, (_, index) => `${String(index).padStart(3, "0")}-${"r".repeat(96)}`);
    for (const name of names) fs.writeFileSync(join(heads, name), "0000000000000000000000000000000000000000\n");
    expect(inspectGitRepository(cwd)).not.toBeNull();
    const batches = vi.mocked(windowsPathFacts.pinWindowsPaths).mock.calls.map(([paths]) => paths)
      .filter(paths => paths.length > 0 && paths.every(path => dirname(path) === heads));
    expect(batches.length).toBeGreaterThan(1);
    // Every path is pinned exactly once, and each helper command line stays below the CreateProcess limit.
    expect(batches.flat().sort()).toEqual(names.map(name => join(heads, name)).sort());
    for (const batch of batches) expect(batch.reduce((total, path) => total + path.length + 3, 0)).toBeLessThan(32_767);
  });

  it.each([
    "[include]\npath = /outside", "[INCLUDE]\nPATH = /outside", "[include \"scope\"]\npath = /outside", "[include.scope]\npath = /outside",
    "[includeIf \"gitdir:/outside\"]\npath = /outside", "[InClUdEiF]\npath = /outside", "[includeIf.gitdir:/outside]\npath = /outside",
    "[mailmap]\nfile = /outside", "[mailmap]\nblob = HEAD:map", "[MAILMAP]\nunknown = anything", "[mailmap \"scope\"]\nfile = /outside",
    "[diff]\norderFile = /outside", "[DIFF]\nORDERFILE = /outside", "[diff \"driver\"]\norderFile = /outside",
    "[core]\nworktree = /outside", "[CORE]\nWORKTREE = /outside", "[core \"scope\"]\nworktree = /outside",
    "[extensions]\nrefStorage = reftable", "[extensions]\nobjectFormat = sha256", "[extensions]\nworktreeConfig = true", "[EXTENSIONS]\nunknown = true",
  ])("refuses routing and backend configuration %j", text => {
    configure(text);
    expect(inspectGitRepository(cwd)).toBeNull();
  });

  it.each([
    "[broken", "key = value", "[core]\ninvalid_key = true", "[core]\nvalue = \"quoted\"", "[core]\nvalue = escaped\\tvalue",
    "[core]\nvalue = continued\\\nline", "[core]\nvalue = unbalanced\"", "[core]\nvalue = text\0", "[core]\nvalue = caf\u00e9",
    "[core]\rvalue = true", "[core] trailing", "[core \"unbalanced]\nvalue = true", "\ufeff[core]\nvalue = true",
  ])("refuses malformed or unimplemented configuration %j", text => {
    configure(text);
    expect(inspectGitRepository(cwd)).toBeNull();
  });

  it("accepts empty configuration, ordinary comments, CRLF and implicit booleans", () => {
    for (const text of ["", "# heading\n; comment\n", "[core] # heading\r\nfilemode\r\nbare = false ; comment\r\n"]) {
      configure(text);
      expect(inspectGitRepository(cwd)).toEqual({ gitDirectory: join(cwd, ".git"), workTree: cwd, referenceBackend: "files", statusSupported: true, remoteListingSupported: true, stateFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
    }
  });

  it("refuses a long malformed assignment with whitespace before a quote", () => {
    configure('[core]\nx=' + " ".repeat(32000) + '"\n');
    expect(inspectGitRepository(cwd)).toBeNull();
  });

  it("inspects worktree configuration even when it is inactive", () => {
    fs.writeFileSync(join(cwd, ".git", "config.worktree"), "[include]\npath = /outside\n");
    expect(inspectGitRepository(cwd)).toBeNull();
  });

  it("refuses a directory in place of configuration", () => {
    fs.rmSync(join(cwd, ".git", "config"));
    fs.mkdirSync(join(cwd, ".git", "config"));
    expect(inspectGitRepository(cwd)).toBeNull();
  });

  it("bounds configuration bytes", () => {
    configure("#".repeat(8 * 1024 * 1024));
    expect(inspectGitRepository(cwd)).not.toBeNull();
    configure("#".repeat(8 * 1024 * 1024 + 1));
    expect(inspectGitRepository(cwd)).toBeNull();
  });

  it("bounds total metadata entries", () => {
    const directory = join(cwd, ".git", "objects");
    for (let index = 0; index < 4096; index++) fs.writeFileSync(join(directory, `object-${index}`), "");
    expect(inspectGitRepository(cwd)).toBeNull();
  });

  it("bounds metadata depth", () => {
    fs.mkdirSync(join(cwd, ".git", ...Array.from({ length: 33 }, () => "nested")), { recursive: true });
    expect(inspectGitRepository(cwd)).toBeNull();
  });

  it("fails closed when an inspection raises", () => {
    vi.spyOn(fs, "lstatSync").mockImplementation(() => { throw new Error("Inspection failed"); });
    expect(inspectGitRepository(cwd)).toBeNull();
  });
});
