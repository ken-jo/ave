import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getLocale, loadLocaleMessages, setLocale } from "../../i18n/index.js";
import * as atomicFile from "../../lib/atomic-file.js";
import { prepareSandboxBareRepositoryCleanup as prepareCleanup } from "../sandbox-bare-repository-cleanup.js";
import { createSandboxQuarantine, sandboxQuarantineRoot } from "../sandbox-quarantine.js";
import { isGrantPathWithin, restrictSandboxGitControlSnapshot } from "../sandbox-write-policy.js";
import { linuxSnapshot } from "./support/linux-git-snapshot.js";

const { warnings } = vi.hoisted(() => ({ warnings: vi.fn() }));
vi.mock("../../lib/logger.js", () => ({ createLogger: () => ({ warn: warnings }) }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, openSync: vi.fn(actual.openSync), lstatSync: vi.fn(actual.lstatSync), closeSync: vi.fn(actual.closeSync) };
});

const prepareSandboxBareRepositoryCleanup = (roots: string[], id: string, initial = linuxSnapshot(roots)) => prepareCleanup(roots, id, initial);

describe("sandbox protected Git quarantine", () => {
  let base: string;
  let root: string;
  let previousLocale: ReturnType<typeof getLocale>;
  beforeEach(async () => {
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(fs.openSync).mockImplementation(actual.openSync);
    vi.mocked(fs.lstatSync).mockImplementation(actual.lstatSync);
    vi.mocked(fs.closeSync).mockImplementation(actual.closeSync);
    previousLocale = getLocale();
    base = realpathSync.native(mkdtempSync(join(tmpdir(), "sandbox-bare-cleanup-")));
    root = join(base, "work");
    mkdirSync(root);
    vi.stubEnv("AVE_HOME", join(base, "host"));
    setLocale("en");
    warnings.mockClear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    setLocale(previousLocale);
    rmSync(base, { recursive: true, force: true });
  });

  const quarantinedEntries = (): string[] => readdirSync(sandboxQuarantineRoot())
    .flatMap(slot => readdirSync(join(sandboxQuarantineRoot(), slot)).map(name => join(sandboxQuarantineRoot(), slot, name)));

  it("moves newly appeared entries intact and reports every restore mapping once", async () => {
    const cleanup = await prepareSandboxBareRepositoryCleanup([root], "bare-layout");
    writeFileSync(join(root, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(root, "config"), "[core]\n bare=true\n");
    for (const name of ["objects", "refs", "hooks"]) {
      mkdirSync(join(root, name));
      writeFileSync(join(root, name, "payload"), name);
    }
    writeFileSync(join(root, "ordinary"), "kept");
    const notice = await cleanup();
    expect(await cleanup()).toBe(notice);
    for (const name of ["HEAD", "objects", "refs", "config", "hooks"]) expect(existsSync(join(root, name))).toBe(false);
    const entries = quarantinedEntries();
    expect(entries).toHaveLength(5);
    for (const path of entries) {
      const name = basename(path).replace(/^\d+-/, "");
      expect(notice).toContain(`${JSON.stringify(join(root, name))} -> ${JSON.stringify(path)}`);
      if (["objects", "refs", "hooks"].includes(name)) expect(readFileSync(join(path, "payload"), "utf8")).toBe(name);
      else expect(readFileSync(path, "utf8")).toContain(name === "HEAD" ? "refs/heads/main" : "bare=true");
    }
    expect(notice).toMatch(/^Sandbox protected Git entries were moved to quarantine \(not deleted\):\n/);
    expect(notice).toContain("Restore each entry from the shown quarantine path to its original path after inspecting it.");
    expect(readFileSync(join(root, "ordinary"), "utf8")).toBe("kept");
    expect(readdirSync(root)).toEqual(["ordinary"]);
    expect(warnings).toHaveBeenCalledTimes(5);
  });

  it("preserves pre-existing entries and hooks without HEAD", async () => {
    writeFileSync(join(root, "config"), "source configuration");
    mkdirSync(join(root, "objects"));
    writeFileSync(join(root, "objects", "original"), "kept");
    const cleanup = await prepareSandboxBareRepositoryCleanup([root], "preserved");
    mkdirSync(join(root, "hooks"));
    expect(await cleanup()).toBeUndefined();
    expect(readFileSync(join(root, "config"), "utf8")).toBe("source configuration");
    expect(readFileSync(join(root, "objects", "original"), "utf8")).toBe("kept");
    expect(existsSync(join(root, "hooks"))).toBe(true);
    expect(warnings).not.toHaveBeenCalled();
  });

  it("reports moved paths and restoration guidance in Korean", async () => {
    await loadLocaleMessages("ko");
    setLocale("ko");
    const quarantine = await createSandboxQuarantine("korean-notice");
    const original = join(root, "config");
    writeFileSync(original, "retained");
    await quarantine.move(original);
    const moved = quarantine.moved[0]!;
    expect(quarantine.notice()).toContain("삭제하지 않고 격리 위치로 옮겼습니다");
    expect(quarantine.notice()).toContain(`${JSON.stringify(original)} -> ${JSON.stringify(moved.quarantined)}`);
    expect(quarantine.notice()).toContain("원래 경로로 각 항목을 복원하세요.");
  });

  it("moves a symbolic link as a link without following its target", async () => {
    const target = join(base, "outside");
    mkdirSync(target);
    writeFileSync(join(target, "original"), "kept");
    const cleanup = await prepareSandboxBareRepositoryCleanup([root], "link-entry");
    symlinkSync(target, join(root, "objects"), "dir");
    const identity = lstatSync(join(root, "objects"));
    await cleanup();
    const [moved] = quarantinedEntries();
    expect(lstatSync(moved!).isSymbolicLink()).toBe(true);
    expect(lstatSync(moved!).ino).toBe(identity.ino);
    expect(readlinkSync(moved!)).toBe(target);
    expect(existsSync(join(root, "objects"))).toBe(false);
    expect(readFileSync(join(target, "original"), "utf8")).toBe("kept");
  });

  it("fails clearly on cross-device rename without deleting or copying the source", async () => {
    const cleanup = await prepareSandboxBareRepositoryCleanup([root], "cross-device");
    writeFileSync(join(root, "HEAD"), "retained");
    vi.spyOn(atomicFile, "replaceStagedFileAsync").mockImplementation(() => {
      throw Object.assign(new Error("cross-device rename"), { code: "EXDEV" });
    });
    await expect(cleanup()).rejects.toThrow(/EXDEV: cross-device rename/);
    expect(readFileSync(join(root, "HEAD"), "utf8")).toBe("retained");
    expect(quarantinedEntries()).toEqual([]);
    expect(warnings).toHaveBeenCalledWith(expect.stringContaining("EXDEV"));
  });

  it("skips an entry whose folder a concurrent writer removed before the sweep reached it", async () => {
    const foreign = join(root, "a", "foreign");
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(root, ".git"), `gitdir: ${foreign}\n`);
    const cleanup = await prepareSandboxBareRepositoryCleanup([root], "concurrent-removal");
    writeFileSync(join(root, "HEAD"), "moved");
    writeFileSync(join(foreign, "config.worktree"), "new control");
    const replace = atomicFile.replaceStagedFileAsync;
    vi.spyOn(atomicFile, "replaceStagedFileAsync").mockImplementation((from, to, ...args) => {
      if (basename(from) !== "HEAD") rmSync(foreign, { recursive: true, force: true });
      return replace(from, to, ...args);
    });
    const notice = await cleanup();
    expect(existsSync(foreign)).toBe(false);
    expect(existsSync(join(root, "HEAD"))).toBe(false);
    expect(notice).toContain(JSON.stringify(join(root, "HEAD")));
    expect(notice).not.toContain("foreign");
    expect(warnings).toHaveBeenCalledWith(expect.stringContaining("disappeared before quarantine"));
  });

  it("still fails when a rename reports ENOENT for an entry that remains", async () => {
    const cleanup = await prepareSandboxBareRepositoryCleanup([root], "enoent-present");
    writeFileSync(join(root, "HEAD"), "retained");
    vi.spyOn(atomicFile, "replaceStagedFileAsync").mockImplementation(() => {
      throw Object.assign(new Error("missing destination"), { code: "ENOENT" });
    });
    await expect(cleanup()).rejects.toThrow(/ENOENT: missing destination/);
    expect(readFileSync(join(root, "HEAD"), "utf8")).toBe("retained");
  });

  it("shares a pending sweep and refuses to overwrite a quarantine destination created during retry", async () => {
    const cleanup = await prepareSandboxBareRepositoryCleanup([root], "lock-drift");
    const path = join(root, "HEAD");
    writeFileSync(path, "retained");
    const replace = atomicFile.replaceStagedFileAsync;
    const rename = vi.fn((_from: string, to: string) => {
      queueMicrotask(() => writeFileSync(to, "other entry"));
      throw Object.assign(new Error("Locked"), { code: "EBUSY" });
    });
    vi.spyOn(atomicFile, "replaceStagedFileAsync").mockImplementationOnce(
      (from, to, _runtime, check, commit) => replace(from, to, { platform: "win32", rename }, check, commit));
    const first = cleanup();
    expect(cleanup()).toBe(first);
    await expect(first).rejects.toThrow(/destination already exists/);
    expect(rename).toHaveBeenCalledOnce();
    expect(readFileSync(path, "utf8")).toBe("retained");
    const [entry] = quarantinedEntries();
    if (entry === undefined) throw new Error("Expected the competing entry to remain");
    expect(readFileSync(entry, "utf8")).toBe("other entry");
  });

  it("retains and reports earlier moves if a later rename fails", async () => {
    const cleanup = await prepareSandboxBareRepositoryCleanup([root], "partial-failure");
    writeFileSync(join(root, "HEAD"), "moved");
    mkdirSync(join(root, "objects"));
    const replace = atomicFile.replaceStagedFileAsync;
    vi.spyOn(atomicFile, "replaceStagedFileAsync").mockImplementation((from, to, ...args) => {
      if (basename(from) === "objects") throw Object.assign(new Error("denied"), { code: "EACCES" });
      return replace(from, to, ...args);
    });
    await expect(cleanup()).rejects.toThrow(/EACCES: denied/);
    const [moved] = quarantinedEntries();
    expect(readFileSync(moved!, "utf8")).toBe("moved");
    expect(existsSync(join(root, "objects"))).toBe(true);
    expect(warnings).toHaveBeenLastCalledWith(expect.stringContaining(`${JSON.stringify(join(root, "HEAD"))} -> ${JSON.stringify(moved)}`));
  });

  it("pins Linux rename directories against a concurrent source-parent link swap", async () => {
    const quarantine = await createSandboxQuarantine("parent-race");
    const original = join(root, "config");
    writeFileSync(original, "sandbox entry");
    const outside = join(base, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "config"), "unrelated user entry");
    const previous = `${root}-previous`;
    const replace = atomicFile.replaceStagedFileAsync;
    const nativeLinux = process.platform === "linux";
    const directories = new Map<number, string>();
    const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const open = actualFs.openSync;
    const stat = actualFs.lstatSync;
    if (!nativeLinux) {
      const linuxProcess = Object.create(process) as NodeJS.Process;
      Object.defineProperty(linuxProcess, "platform", { value: "linux" });
      vi.stubGlobal("process", linuxProcess);
      vi.spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
        const fd = open(path, flags, mode);
        directories.set(fd, String(path));
        return fd;
      });
      vi.spyOn(fs, "lstatSync").mockImplementation(((path: fs.PathLike, options?: fs.StatOptions) => {
        const anchor = /^\/proc\/self\/fd\/(\d+)\/(.+)$/.exec(String(path));
        return stat(anchor ? join(directories.get(Number(anchor[1]))!, anchor[2]!) : path, options);
      }) as typeof fs.lstatSync);
    }
    const close = vi.spyOn(fs, "closeSync");
    vi.spyOn(atomicFile, "replaceStagedFileAsync").mockImplementation((from, to, ...args) => {
      expect(from).toMatch(/^\/proc\/self\/fd\/\d+\/config$/);
      expect(to).toMatch(/^\/proc\/self\/fd\/\d+\/1-config$/);
      renameSync(root, previous);
      symlinkSync(outside, root, "dir");
      if (nativeLinux) return replace(from, to, ...args);
      else {
        const target = /^\/proc\/self\/fd\/(\d+)\/(.+)$/.exec(to)!;
        return replace(join(previous, "config"), join(directories.get(Number(target[1]))!, target[2]!), ...args);
      }
    });
    close.mockClear();
    await expect(quarantine.move(original)).rejects.toThrow(/identity changed/);
    expect(close).toHaveBeenCalledTimes(2);
    expect(readFileSync(join(outside, "config"), "utf8")).toBe("unrelated user entry");
    expect(quarantine.moved).toHaveLength(1);
    expect(readFileSync(quarantine.moved[0]!.quarantined, "utf8")).toBe("sandbox entry");
    expect(existsSync(join(previous, "config"))).toBe(false);
  });

  it("preserves a real root replacement between the outer identity check and quarantine", async () => {
    const cleanup = await prepareSandboxBareRepositoryCleanup([root], "original-root-identity");
    writeFileSync(join(root, "HEAD"), "original HEAD");
    writeFileSync(join(root, "config"), "original config");
    const previous = `${root}-previous`;
    const { lstatSync: lstat } = await vi.importActual<typeof import("node:fs")>("node:fs");
    let replaced = false;
    vi.mocked(fs.lstatSync).mockImplementation(((path, options) => {
      const result = lstat(path, options);
      if (String(path) === root && !replaced) {
        replaced = true;
        renameSync(root, previous);
        mkdirSync(root);
        writeFileSync(join(root, "HEAD"), "unrelated HEAD");
        writeFileSync(join(root, "config"), "unrelated config");
      }
      return result;
    }) as typeof fs.lstatSync);
    await expect(cleanup()).rejects.toThrow(/identity changed/);
    expect(readFileSync(join(root, "HEAD"), "utf8")).toBe("unrelated HEAD");
    expect(readFileSync(join(root, "config"), "utf8")).toBe("unrelated config");
    expect(readFileSync(join(previous, "HEAD"), "utf8")).toBe("original HEAD");
    expect(readFileSync(join(previous, "config"), "utf8")).toBe("original config");
    expect(quarantinedEntries()).toEqual([]);
  });

  it("uses unique timestamped invocation slots", async () => {
    const first = await createSandboxQuarantine("same-invocation");
    const second = await createSandboxQuarantine("same-invocation");
    const path = join(root, "config");
    writeFileSync(path, "retained");
    await first.move(path);
    expect(first.notice()).toContain(JSON.stringify(path));
    expect(first.moved).toHaveLength(1);
    expect(second.notice()).toBeUndefined();
    const slots = readdirSync(sandboxQuarantineRoot());
    expect(slots).toHaveLength(2);
    expect(new Set(slots).size).toBe(2);
    for (const slot of slots) expect(slot).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  // Windows filenames cannot contain newline characters.
  it.skipIf(process.platform === "win32")("quotes control characters in notices", async () => {
    const quarantine = await createSandboxQuarantine("control-characters");
    const path = join(root, "config\nextra");
    writeFileSync(path, "retained");
    await quarantine.move(path);
    expect(quarantine.notice()).toContain(JSON.stringify(path));
    expect(quarantine.notice()).not.toContain("config\nextra");
  });

  it("refuses a symbolic quarantine namespace before moving user data", async () => {
    mkdirSync(join(base, "host"));
    const outside = join(base, "outside");
    mkdirSync(outside);
    symlinkSync(outside, sandboxQuarantineRoot(), "dir");
    await expect(createSandboxQuarantine("namespace-link")).rejects.toThrow("not a link");
    expect(readdirSync(outside)).toEqual([]);
  });

  it("refuses a replaced quarantine slot without following its symbolic link", async () => {
    const quarantine = await createSandboxQuarantine("replaced-slot");
    const [slot] = readdirSync(sandboxQuarantineRoot());
    const slotPath = join(sandboxQuarantineRoot(), slot!);
    renameSync(slotPath, `${slotPath}-previous`);
    const outside = join(base, "outside");
    mkdirSync(outside);
    symlinkSync(outside, slotPath, "dir");
    const source = join(root, "config");
    writeFileSync(source, "retained");
    await expect(quarantine.move(source)).rejects.toThrow();
    expect(readFileSync(source, "utf8")).toBe("retained");
    expect(readdirSync(outside)).toEqual([]);
  });

  it("preserves an unrelated replacement root", async () => {
    const cleanup = await prepareSandboxBareRepositoryCleanup([root], "replacement");
    renameSync(root, join(base, "previous"));
    mkdirSync(root);
    writeFileSync(join(root, "HEAD"), "unrelated");
    await expect(cleanup()).rejects.toThrow("write root identity changed");
    expect(readFileSync(join(root, "HEAD"), "utf8")).toBe("unrelated");
  });

  it("leaves ordinary names inside an existing repository alone", async () => {
    mkdirSync(join(root, ".git", "objects"), { recursive: true });
    mkdirSync(join(root, ".git", "refs"));
    writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
    const cleanup = await prepareSandboxBareRepositoryCleanup([root], "existing-repository");
    writeFileSync(join(root, "HEAD"), "ordinary source file");
    expect(await cleanup()).toBeUndefined();
    expect(readFileSync(join(root, "HEAD"), "utf8")).toBe("ordinary source file");
    expect(warnings).not.toHaveBeenCalled();
  });

  it.each([
    "config", "config.worktree", "commondir", "gitdir", "hooks/pre-commit", "info/attributes",
    "objects/info/alternates", "objects/info/http-alternates", "modules/new/config", "worktrees/new/gitdir",
  ])("quarantines a newly created %s while retaining ordinary repository data", async (control) => {
    const marker = join(root, ".git");
    mkdirSync(marker);
    writeFileSync(join(marker, "HEAD"), "ref: refs/heads/main\n");
    const cleanup = await prepareSandboxBareRepositoryCleanup([root], `new-${control}`);
    const path = join(marker, control);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "new control");
    const notice = await cleanup();
    expect(notice).toContain("moved to quarantine");
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(join(marker, "HEAD"), "utf8")).toBe("ref: refs/heads/main\n");
    expect(quarantinedEntries()).toHaveLength(1);
  });

  it("quarantines a newly created hooks-only marker of the write root and leaves nested repositories", async () => {
    const cleanup = await prepareSandboxBareRepositoryCleanup([root], "new-marker");
    const marker = join(root, ".git");
    const nested = join(root, "nested", ".git", "hooks");
    mkdirSync(join(marker, "hooks"), { recursive: true });
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(marker, "hooks", "pre-commit"), "preserved hook");
    const notice = await cleanup();
    expect(notice).toContain(JSON.stringify(marker));
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(nested)).toBe(true);
    const [moved] = quarantinedEntries();
    expect(readFileSync(join(moved!, "hooks", "pre-commit"), "utf8")).toBe("preserved hook");
  });

  it.each(["file", "link"] as const)("quarantines a new marker %s without reading its external target", async kind => {
    const outside = join(base, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "config"), "external configuration");
    const cleanup = await prepareSandboxBareRepositoryCleanup([root], `new-marker-${kind}`);
    const marker = join(root, ".git");
    if (kind === "file") writeFileSync(marker, `gitdir: ${outside}\n`);
    else symlinkSync(outside, marker, "dir");
    expect(await cleanup()).toContain(JSON.stringify(marker));
    expect(existsSync(marker)).toBe(false);
    const [moved] = quarantinedEntries();
    if (kind === "link") expect(lstatSync(moved!).isSymbolicLink()).toBe(true);
    else expect(readFileSync(moved!, "utf8")).toBe(`gitdir: ${outside}\n`);
    expect(readFileSync(join(outside, "config"), "utf8")).toBe("external configuration");
  });

  it("moves new routing pointers and symbolic controls without selecting their targets", async () => {
    const marker = join(root, ".git");
    mkdirSync(marker);
    writeFileSync(join(marker, "HEAD"), "ref: refs/heads/main\n");
    const outside = join(base, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "config"), "unrelated config");
    const cleanup = await prepareSandboxBareRepositoryCleanup([root], "untrusted-routing");
    writeFileSync(join(marker, "commondir"), outside);
    symlinkSync(outside, join(marker, "hooks"), "dir");
    await cleanup();
    expect(readFileSync(join(outside, "config"), "utf8")).toBe("unrelated config");
    const moved = quarantinedEntries();
    expect(moved).toHaveLength(2);
    expect(moved.some(path => lstatSync(path).isSymbolicLink() && readlinkSync(path) === outside)).toBe(true);
  });

  it.each(["modules", "worktrees"] as const)("moves a new cyclic %s link without resolving its target", async name => {
    const marker = join(root, ".git");
    mkdirSync(marker);
    writeFileSync(join(marker, "HEAD"), "root HEAD");
    const cleanup = await prepareSandboxBareRepositoryCleanup([root], `cyclic-${name}`);
    const path = join(marker, name);
    symlinkSync(name, path, "dir");
    expect(await cleanup()).toContain(JSON.stringify(path));
    const [moved] = quarantinedEntries();
    expect(lstatSync(moved!).isSymbolicLink()).toBe(true);
    expect(readlinkSync(moved!)).toBe(name);
  });

  it("quarantines a replaced marker without treating the replacement as a trusted store", async () => {
    const marker = join(root, ".git");
    mkdirSync(marker);
    writeFileSync(join(marker, "HEAD"), "original HEAD");
    const cleanup = await prepareSandboxBareRepositoryCleanup([root], "replaced-marker");
    renameSync(marker, join(root, "previous-metadata"));
    mkdirSync(marker);
    writeFileSync(join(marker, "commondir"), "invalid new routing bytes");
    expect(await cleanup()).toContain(JSON.stringify(marker));
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(join(root, "previous-metadata", "HEAD"), "utf8")).toBe("original HEAD");
    expect(readFileSync(join(quarantinedEntries()[0]!, "commondir"), "utf8")).toBe("invalid new routing bytes");
  });

  it("never changes controls in an inaccessible external store selected before preparation", async () => {
    const store = join(base, "external-store");
    mkdirSync(store);
    writeFileSync(join(store, "HEAD"), "external HEAD");
    writeFileSync(join(root, ".git"), `gitdir: ${store}\n`);
    const cleanup = await prepareSandboxBareRepositoryCleanup([root], "external-store");
    writeFileSync(join(store, "config.worktree"), "external new control");
    expect(await cleanup()).toBeUndefined();
    expect(readFileSync(join(store, "config.worktree"), "utf8")).toBe("external new control");
  });

  it("sweeps an already resolved common store inside a writable root through an external gitdir", async () => {
    const store = join(base, "external-store");
    const common = join(root, "common");
    mkdirSync(store);
    mkdirSync(common);
    writeFileSync(join(store, "HEAD"), "external HEAD");
    writeFileSync(join(store, "commondir"), `${common}\n`);
    writeFileSync(join(root, ".git"), `gitdir: ${store}\n`);
    const cleanup = await prepareSandboxBareRepositoryCleanup([root], "writable-common");
    writeFileSync(join(common, "config.worktree"), "new common control");
    expect(await cleanup()).toContain(JSON.stringify(join(common, "config.worktree")));
    expect(existsSync(join(common, "config.worktree"))).toBe(false);
    expect(readFileSync(quarantinedEntries()[0]!, "utf8")).toBe("new common control");
    expect(readFileSync(join(store, "HEAD"), "utf8")).toBe("external HEAD");
  });

  it.each(["modules", "worktrees"] as const)("quarantines an entirely new %s metadata store", async container => {
    const marker = join(root, ".git");
    mkdirSync(marker);
    writeFileSync(join(marker, "HEAD"), "existing root HEAD");
    const cleanup = await prepareSandboxBareRepositoryCleanup([root], `new-${container}-store`);
    const store = join(marker, container, "new");
    mkdirSync(join(store, "objects"), { recursive: true });
    mkdirSync(join(store, "refs"));
    writeFileSync(join(store, "HEAD"), "new store HEAD");
    writeFileSync(join(store, "config"), "new store configuration");
    expect(await cleanup()).toContain(JSON.stringify(join(marker, container)));
    expect(existsSync(store)).toBe(false);
    const moved = quarantinedEntries().map(path => join(path, "new"))[0];
    expect(readFileSync(join(moved!, "HEAD"), "utf8")).toBe("new store HEAD");
    expect(readFileSync(join(moved!, "config"), "utf8")).toBe("new store configuration");
    expect(lstatSync(join(moved!, "objects")).isDirectory()).toBe(true);
    expect(readFileSync(join(marker, "HEAD"), "utf8")).toBe("existing root HEAD");
  });

  it.each(["metadata", "bare"] as const)("keeps the actual policy snapshot before a new %s control appears", async kind => {
    const marker = join(root, ".git");
    if (kind === "metadata") {
      mkdirSync(marker);
      writeFileSync(join(marker, "HEAD"), "ref: refs/heads/main\n");
    }
    const initial = linuxSnapshot([root]);
    const path = kind === "metadata" ? join(marker, "config.worktree") : join(root, "config");
    writeFileSync(path, "appeared after policy");
    const cleanup = await prepareSandboxBareRepositoryCleanup([root], "actual-policy-baseline", initial);
    expect(await cleanup()).toContain(JSON.stringify(path));
    expect(existsSync(path)).toBe(false);
  });

  it("quarantines only effective roots when a later floor withholds another captured root", async () => {
    const retained = join(root, "retained");
    const withheld = join(root, "withheld");
    for (const directory of [retained, withheld]) {
      mkdirSync(join(directory, ".git"), { recursive: true });
      writeFileSync(join(directory, ".git", "HEAD"), "ref: refs/heads/main\n");
    }
    const initial = linuxSnapshot([retained, withheld]);
    expect(initial.roots.size).toBe(2);
    const cleanup = await prepareSandboxBareRepositoryCleanup([retained], "effective-roots", initial);
    const retainedControl = join(retained, ".git", "config.worktree");
    const withheldControl = join(withheld, ".git", "config.worktree");
    writeFileSync(retainedControl, "retained root new control");
    writeFileSync(withheldControl, "withheld root external control");
    const notice = await cleanup();
    expect(notice).toContain(JSON.stringify(retainedControl));
    expect(notice).not.toContain(withheldControl);
    expect(existsSync(retainedControl)).toBe(false);
    expect(readFileSync(withheldControl, "utf8")).toBe("withheld root external control");
  });

  it("preserves an excluded nested store while sweeping accessible controls in the same write root", async () => {
    const blocked = join(root, "private-store");
    for (const directory of [root, blocked]) {
      mkdirSync(join(directory, ".git"), { recursive: true });
      writeFileSync(join(directory, ".git", "HEAD"), "ref: refs/heads/main\n");
    }
    const initial = restrictSandboxGitControlSnapshot(linuxSnapshot([root, blocked]), [root, blocked], path =>
      isGrantPathWithin(blocked, path));
    const cleanup = await prepareSandboxBareRepositoryCleanup([root], "excluded-nested-store", initial);
    const accessibleControl = join(root, ".git", "config.worktree");
    const blockedControl = join(blocked, ".git", "config.worktree");
    writeFileSync(accessibleControl, "new accessible control");
    writeFileSync(blockedControl, "concurrent external control");
    const notice = await cleanup();
    expect(notice).toContain(JSON.stringify(accessibleControl));
    expect(notice).not.toContain(blocked);
    expect(existsSync(accessibleControl)).toBe(false);
    expect(readFileSync(blockedControl, "utf8")).toBe("concurrent external control");
  });

  it("fails instead of moving a new metadata directory containing an excluded descendant", async () => {
    const marker = join(root, ".git");
    const protectedPath = join(marker, "private-data");
    const initial = restrictSandboxGitControlSnapshot(linuxSnapshot([root]), [root], (path, includesChildren) =>
      isGrantPathWithin(protectedPath, path) || (includesChildren === true && isGrantPathWithin(path, protectedPath)));
    const cleanup = await prepareSandboxBareRepositoryCleanup([root], "excluded-descendant", initial);
    mkdirSync(marker);
    writeFileSync(protectedPath, "external protected data");
    writeFileSync(join(marker, "config"), "new config");
    await expect(cleanup()).rejects.toThrow("quarantine would include a protected path");
    expect(readFileSync(protectedPath, "utf8")).toBe("external protected data");
    expect(readFileSync(join(marker, "config"), "utf8")).toBe("new config");
    expect(quarantinedEntries()).toEqual([]);
  });

  it.each(["gitdir", "commondir"] as const)("quarantines the first missing %s routing ancestor without following a new link", async kind => {
    const storage = join(root, "storage");
    const missing = join(storage, "future");
    const target = join(missing, "metadata");
    const actualParent = join(root, "actual-parent");
    mkdirSync(storage);
    mkdirSync(join(actualParent, "metadata"), { recursive: true });
    writeFileSync(join(actualParent, "metadata", "config"), "pre-existing target configuration");
    if (kind === "gitdir") writeFileSync(join(root, ".git"), `gitdir: ${target}\n`);
    else {
      mkdirSync(join(root, ".git"));
      writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(join(root, ".git", "commondir"), `${target}\n`);
    }
    const initial = linuxSnapshot([root]);
    expect(initial.absent).toContain(missing);
    const cleanup = await prepareSandboxBareRepositoryCleanup([root], `missing-${kind}`, initial);
    symlinkSync(actualParent, missing, "dir");
    expect(await cleanup()).toContain(JSON.stringify(missing));
    const [moved] = quarantinedEntries();
    expect(lstatSync(moved!).isSymbolicLink()).toBe(true);
    expect(readlinkSync(moved!)).toBe(actualParent);
    expect(readFileSync(join(actualParent, "metadata", "config"), "utf8")).toBe("pre-existing target configuration");
    expect(existsSync(missing)).toBe(false);
  });
});
