import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isCommittedAtomicWriteError } from "../../lib/atomic-file.js";
import { createLogger } from "../../lib/logger.js";
import { isSensitivePath } from "../../permissions/sensitive-paths.js";
import { aveHome, getAveHomePrivacyFailure } from "../../shared/ave-home.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { canonicalWorkflowJson, resultHashOf } from "../../shared/workflow-template-output.js";
import { GIT_LFS_SCAN_WARNING, type StageWorkspace, type TemplateStage, type WorkspaceRefusal as Refusal } from "../../shared/workflow-template-types.js";
import { isStageId } from "../template-graph.js";
import { type NameReader, plainFolderIgnore, projectFoldsCase } from "./folder-ignore.js";
import { createHostGit, type HostGit, HostGitError } from "./host-git.js";
import { type FolderId, hasRetiredFolder, holdDir, type NodeId, openSource, type OwnedDir, OwnedFsError, type Pin, realDirId, realWithin, type SourceRoot } from "./owned-fs.js";
import { createStageRemovalRetry } from "./stage-removal-retry.js";
import type { JoinConflict } from "./shipped-shapes.js";
import type { RemovedRunProject, RunRef, StageWorkspaceProvider } from "./stage-workspace.js";
import { ADMIN_MARK, adminPinOf, IGNORE_PREFIX, isIgnoreFolder, JOIN_DIR, OUT_DIR, PIN_DIR, RUN_FILE, RUN_MARK, runBranch, runPinOf, runRootOf, runSlug, stageDirName, stageMarkerOf, stagePinOf, WORKTREES_DIR } from "./workspace-layout.js";
import { isRecordFilePath, isWorkspaceRecord, type LiveRepo, type OutputFile, ownerOf, type PendingStageRemoval, recordFits, type Registration, runFolderOf, type StageEntry, samePath, vetRecordPath, type WorkspaceRecord } from "./workspace-record.js";
import { copySeedFiles, hashSeedFile, listSeedFiles, MAX_SEED_BYTES, MAX_SEED_FILES, type SeedRules } from "./workspace-seed.js";
import { isHostWorkspaceConsumable } from "../../shared/host-workspace-gate.js";

const log = createLogger("work-board-stage-workspace");

type ConflictFile = JoinConflict["files"][number];
/** A run folder as one call holds it: its record, and the directories `<worktrees>/<project>/<run>` as they were when it was read.
 * `live` is the project the caller has open, there only while the record's path for its project is that one by text; its `gitDir` is
 * there once this call asked git in it and found the repository the record names. */
interface Held { runRoot: string; file: WorkspaceRecord; project: OwnedDir; run: OwnedDir; live?: LiveRepo }
/** A field of a record that no longer names what is there: of the run folder itself (`host`), or of the project and its repository
 * (`repo`); or a path of the record that is not the open project's by text, of which nothing was asked (`unverified`). */
interface Mismatch { field: string; side: "host" | "repo" | "unverified" }

export interface StageWorkspaceOptions {
  git?: HostGit;
  /** The secret-file test; the default is the permission layer's own. */
  sensitive?: (absolutePath: string) => boolean;
  seedLimits?: { files: number; bytes: number };
  /** Which runs may lose their output folder: those with no record whose item is gone, as the stores are now. With none, or an
   * answer of undefined, nothing is discarded. */
  removable?: () => Promise<((run: { runId: string; itemId: number }) => boolean) | undefined>;
  /** How a folder's names and their identities are read when a plain project's case rule is asked for; the default reads the disk. */
  nameReader?: NameReader;
  /** The highest folder a plain-folder check looks at, itself included; with none it looks up to the volume root. */
  plainCeiling?: string;
}

/** A file's bytes as the text they are: none replaced, no leading mark dropped. Text that names a registration or a record is compared
 * with what the run holds, and bytes that are no text would compare as other text; they throw instead. */
const EXACT_TEXT = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const exactText = (bytes: Buffer | undefined): string | undefined => bytes === undefined ? undefined : EXACT_TEXT.decode(bytes);
/** The path a `gitdir` file holds: git ends it with one line break, and nothing else is taken off. */
const gitdirOf = (text: string): string => text.endsWith("\n") ? text.slice(0, -1) : text;

/** The mismatches already reported in this process, by record. */
const warnedOnce = new Set<string>();

/** Git writes the two files that tie a worktree to its registration as absolute paths, whatever the repository is configured to. */
const ABSOLUTE_LINKS = ["-c", "worktree.useRelativePaths=false"];
/** Before every commit or ref in an argument vector: git reads what follows as one, never as an option. */
const END_OF_OPTIONS = "--end-of-options";
const NUL = "\0";
const nul = (text: string): string[] => text.split(NUL).filter(entry => entry !== "");
const chunked = <T>(items: readonly T[], size = 200): T[][] => Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size));
const LFS_POINTER_MAX_BYTES = 1024;
const LFS_POINTER = /^version https:\/\/(?:git-lfs|hawser)\.github\.com\/spec\/v1\r?\n(?:ext-\d+-[^\s]+ sha256:[0-9a-f]{64}\r?\n)*oid sha256:[0-9a-f]{64}\r?\nsize \d+\r?\n?$/u;

async function isLfsPointer(root: OwnedDir, path: string): Promise<boolean> {
  const segments = path.split("/");
  const parent = root.walk(segments.slice(0, -1));
  const name = segments[segments.length - 1];
  if (!parent?.isFile(name)) return false;
  const source = await openSource(parent, [name]);
  try {
    const size = (await source.stat()).size;
    if (size === 0 || size > LFS_POINTER_MAX_BYTES) return false;
    // Bound the read even if the file grows after stat.
    const bytes = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await source.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    parent.check();
    return offset === size && LFS_POINTER.test(bytes.toString("latin1", 0, offset));
  } finally {
    await source.close();
  }
}

/** Stage workspaces under `<aveHome>/worktrees`: a git worktree per stage for a git project, a seeded plain folder otherwise. */
export function createStageWorkspaceProvider(options: StageWorkspaceOptions = {}): StageWorkspaceProvider & { dispose(): void } {
  const removals = createStageRemovalRetry();
  let disposed = false;
  const removalAbort = new AbortController();
  const git = options.git ?? createHostGit();
  const plainCeiling = options.plainCeiling === undefined ? undefined : realpathSync.native(options.plainCeiling);
  const sensitive = options.sensitive ?? ((path: string) => isSensitivePath(path, "read") !== null);
  const roots = new Map<string, string>();
  const chains = new Map<string, Promise<unknown>>();

  /** One call at a time per run: parallel stages share the run file and the repository's worktree list. */
  function serial<T>(runId: string, work: () => Promise<T>): Promise<T> {
    const next = (chains.get(runId) ?? Promise.resolve()).then(work, work);
    const tail = next.catch(() => undefined);
    chains.set(runId, tail);
    void tail.then(() => { if (chains.get(runId) === tail) chains.delete(runId); });
    return next;
  }

  const worktreesRoot = (): string => join(aveHome(), WORKTREES_DIR);

  /** The project and run levels of a run folder, held from the home down; null when one is no real directory, or the folder is not two
   * levels below the home's `worktrees`. */
  function chainOf(runRoot: string): Pick<Held, "project" | "run"> | null {
    const projectPath = dirname(runRoot);
    if (!samePath(dirname(projectPath), worktreesRoot())) return null;
    try {
      const project = holdDir(aveHome()).existing(WORKTREES_DIR)?.existing(basename(projectPath));
      const run = project?.existing(basename(runRoot));
      return project !== undefined && run !== undefined ? { project, run } : null;
    } catch {
      return null;
    }
  }

  const runPin = (at: Pick<Held, "runRoot" | "project">): Pin => ({ dir: at.project, name: runPinOf(basename(at.runRoot)) });
  /** Unlinks a pin whose anchor is gone, as it then holds nothing; with "any", one whose anchor is still there too. */
  async function dropPin(dir: OwnedDir, name: string, any?: "any", signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const id = any === "any" ? (dir.isFile(name) ? dir.entryId(name) : undefined) : dir.entryId(name, "single-link-file");
    if (id !== undefined) await dir.remove(name, id, "verify-reparse", signal);
  }

  /** The record `open` wrote into this folder, or null: a file of another shape or version, a link, a file that has a second name, or a
   * record that does not name this very folder, by its pinned anchor, as its own directs nothing. */
  function readRunFile(at: Pick<Held, "runRoot" | "project" | "run">): WorkspaceRecord | null {
    try {
      const text = at.run.readFile(RUN_FILE);
      if (text === undefined) return null;
      const file: unknown = JSON.parse(EXACT_TEXT.decode(text));
      return isWorkspaceRecord(file) && recordFits(aveHome(), { path: at.runRoot, id: at.run.id, self: at.run.mark(RUN_MARK, runPin(at)) }, file) ? file : null;
    } catch {
      return null;
    }
  }

  const noLink = (error: unknown): boolean => error instanceof OwnedFsError && error.reason === "no-link";
  const devOf = (id: NodeId): string => id.slice(0, id.indexOf(":"));

  function writeRunFile(at: Pick<Held, "run">, file: WorkspaceRecord): void {
    at.run.writeFileAtomic(RUN_FILE, JSON.stringify(file));
  }

  /** The project the caller has open, as it really is on disk, when the record's path for its project is that one by text. Only the
   * caller's path is asked about, never the record's. */
  function liveOf(file: WorkspaceRecord, projectRoot: string | undefined): Pick<Held, "live"> {
    if (file.project === undefined || projectRoot === undefined) return {};
    try {
      const root = vetRecordPath("project", file.project.root, { root: realpathSync.native(projectRoot) });
      return root === undefined ? {} : { live: { root } };
    } catch {
      return {};
    }
  }

  /** The run's folder and record, found again after a restart by the slug of its item and run; a record of another item or run is none. */
  function locate(run: Pick<RunRef, "runId" | "itemId" | "projectRoot">): Held | null {
    const slug = runSlug(run.itemId, run.runId);
    const known = roots.get(slug);
    let candidates: string[];
    if (known !== undefined) candidates = [known];
    else {
      try {
        candidates = (holdDir(aveHome()).existing(WORKTREES_DIR)?.list() ?? []).map(project => join(worktreesRoot(), project, slug));
      } catch {
        return null;
      }
    }
    for (const runRoot of candidates) {
      const chain = chainOf(runRoot);
      const file = chain === null ? null : readRunFile({ runRoot, ...chain });
      if (chain === null || file === null || file.runId !== run.runId || file.itemId !== run.itemId) continue;
      roots.set(slug, runRoot);
      const at = { runRoot, file, ...chain, ...liveOf(file, run.projectRoot) };
      if (at.live !== undefined) schedulePendingRemovals(at);
      return at;
    }
    return null;
  }

  /** A folder of the run by the identity its record holds: undefined when it is gone, a throw when another thing has its name. */
  const outOf = (at: Held): OwnedDir | undefined => at.file.outDir === undefined ? undefined : at.run.child(OUT_DIR, at.file.outDir);
  /** What a stop while a stage folder was seeded left of the ignore matcher. */
  async function clearIgnoreFolders(at: Held, signal?: AbortSignal): Promise<void> {
    for (const name of at.run.list()) if (isIgnoreFolder(name)) await at.run.remove(name, undefined, "verify-reparse", signal);
  }

  /** The `worktrees` folder of the run's repository, held from the directory git gave for the open project in this call; a throw, with
   * nothing asked, while the record's repository was not found to be that one. */
  function repoWorktrees(at: Held): OwnedDir | undefined {
    const gitDir = at.live?.gitDir;
    if (gitDir === undefined || at.file.repo === undefined) throw new OwnedFsError("not-plain", "the record's repository is not the open project's");
    return holdDir(gitDir, at.file.repo.id).existing("worktrees");
  }
  /** Where a registration's pin is. A pin is on its anchor's volume: beside the run folder for a repository on the home's device, and
   * else in the repository's own `ave-pins`, which a stage cannot write either. With "make", that folder is made when it is not there. */
  function adminPin(at: Held, key: string, make?: "make"): Pin {
    const name = adminPinOf(basename(at.runRoot), key);
    const repo = at.file.repo;
    if (repo === undefined || devOf(repo.id) === devOf(at.project.id)) return { dir: at.project, name };
    const gitDir = at.live?.gitDir;
    if (gitDir === undefined) throw new OwnedFsError("not-plain", "the record's repository is not the open project's");
    const common = holdDir(gitDir, repo.id);
    const dir = make === "make" ? common.ensure(PIN_DIR) : common.existing(PIN_DIR);
    if (dir === undefined) throw new OwnedFsError("changed", "the anchor's pin is gone");
    return { dir, name };
  }

  /**
   * The registration git made for a folder of the run, read from the folder's `.git` file and taken only when the two name each other by
   * identity: the admin folder lies in this repository's `worktrees`, and its `gitdir` file points into this very folder of this very run
   * folder. Any other is not the run's.
   */
  function captureRegistration(at: Held, key: string, folder: OwnedDir): { worktrees: OwnedDir; held: OwnedDir; admin: string; gitdir: string } | undefined {
    try {
      const admin = vetRecordPath("link", exactText(folder.readFile(".git")) ?? "", at.live);
      if (admin === undefined) return undefined;
      const worktrees = repoWorktrees(at);
      const held = worktrees?.existing(basename(admin));
      const text = exactText(held?.readFile("gitdir"));
      if (worktrees === undefined || held === undefined || text === undefined) return undefined;
      const gitdir = resolve(admin, gitdirOf(text));
      // A registration no later call would take is not recorded.
      const own = runFolderOf(at.run, key, gitdir);
      return own !== undefined && realDirId(own) === folder.id ? { worktrees, held, admin, gitdir } : undefined;
    } catch {
      return undefined;
    }
  }

  /** Records the registration of a folder git was asked to fill, whatever git then answered, held by an anchor the host makes in its
   * admin folder. If the pin cannot be established, the admin folder stays for recovery. */
  async function recordRegistration(at: Held, key: string, folder: OwnedDir | undefined, signal?: AbortSignal): Promise<Registration | undefined> {
    signal?.throwIfAborted();
    const known = at.file.registrations[key];
    if (known !== undefined || folder === undefined) return known;
    const found = captureRegistration(at, key, folder);
    if (found === undefined) return undefined;
    let id: FolderId;
    try { id = await found.held.anchor(ADMIN_MARK, adminPin(at, key, "make")); } catch (error) {
      await dropAdminPin(at, key, signal).catch(() => undefined);
      throw error;
    }
    signal?.throwIfAborted();
    const registration: Registration = { admin: found.admin, id, gitdir: found.gitdir };
    at.file.registrations[key] = registration;
    writeRunFile(at, at.file);
    return registration;
  }

  /** Where a recorded registration is in the repository's `worktrees`, as long as it is still the admin folder that was recorded and
   * still points at the run's folder; undefined when it is gone, a throw when another thing is there. The run's folder is removed before
   * its registration: while something has its name, that is the directory the record names. */
  function ownRegistration(at: Held, key: string, registration: Registration): { worktrees: OwnedDir; name: string } | undefined {
    const admin = vetRecordPath("admin", registration.admin, at.live);
    if (admin === undefined) throw new OwnedFsError("not-plain", "the registration is not in the run's repository");
    const name = basename(admin);
    const worktrees = repoWorktrees(at);
    if (worktrees === undefined) return undefined;
    const own = runFolderOf(at.run, key, registration.gitdir);
    if (own === undefined) throw new OwnedFsError("changed", "the registration points outside the run's folder");
    // Asked of the held run folder: one that took its place would show the folder gone while it is still there.
    const folder = at.run.entryId(basename(own));
    if (folder !== undefined && folder !== (key === JOIN_DIR ? at.file.joinDir : at.file.stages[key]?.dir)) throw new OwnedFsError("changed", "the registration points at a folder the run did not make");
    let pin: Pin | undefined;
    try { pin = adminPin(at, key); } catch (error) {
      if (!(error instanceof OwnedFsError) || error.reason !== "changed") throw error;
    }
    if (pin !== undefined && hasRetiredFolder(registration.id, pin)) return { worktrees, name };
    if (worktrees.entryId(name) === undefined) return undefined;
    const held = worktrees.child(name, registration.id);
    held?.mark(ADMIN_MARK, adminPin(at, key));
    const text = exactText(held?.readFile("gitdir"));
    if (text === undefined || !samePath(resolve(admin, gitdirOf(text)), registration.gitdir)) throw new OwnedFsError("changed", "the registration no longer points at the run's folder");
    return { worktrees, name };
  }

  /** Unlinks a registration's pin whose anchor is gone; a repository's `ave-pins` goes with its last pin. */
  async function dropAdminPin(at: Held, key: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    let pin: Pin;
    try { pin = adminPin(at, key); } catch (error) {
      if (error instanceof OwnedFsError && error.reason === "changed") return;
      throw error;
    }
    await dropPin(pin.dir, pin.name, undefined, signal);
    signal?.throwIfAborted();
    if (pin.dir !== at.project) pin.dir.removeSelfIfEmpty();
  }

  /** The run's own pins in a repository on another device than the home, those of registrations left there too; the repository is held
   * by the identity its record names, and only names of this run are asked about. */
  async function dropRepositoryPins(at: Held, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const repo = at.file.repo;
    if (repo === undefined || devOf(repo.id) === devOf(at.project.id)) return;
    let pins: OwnedDir | undefined;
    // A repository that is no longer the one recorded keeps its pins.
    try { pins = holdDir(repo.gitDir, repo.id).existing(PIN_DIR); } catch { return; }
    if (pins === undefined) return;
    const own = `${basename(at.runRoot)}.`;
    for (const name of pins.list()) if (name.startsWith(own) && name.endsWith(".pin")) await dropPin(pins, name, "any", signal);
    signal?.throwIfAborted();
    pins.removeSelfIfEmpty();
  }

  /** Takes the run's own registration out of the repository, host-side and by identity. Git's prune is never run: it would drop every
   * registration whose folder is missing, the user's too. */
  async function removeRegistration(at: Held, key: string, signal?: AbortSignal): Promise<void> {
    const registration = at.file.registrations[key];
    if (registration === undefined) return;
    await assertRepository(at);
    signal?.throwIfAborted();
    if (at.run.entryId(key === JOIN_DIR ? JOIN_DIR : stageDirName(key)) !== undefined) {
      throw new OwnedFsError("changed", "the registration points at a folder the run did not make");
    }
    const found = ownRegistration(at, key, registration);
    if (found !== undefined) {
      await found.worktrees.remove(found.name, registration.id, "verify-reparse", signal, { ...adminPin(at, key), preserve: "gitdir" });
      signal?.throwIfAborted();
      if (found.worktrees.entryId(found.name) !== undefined) {
        log.warn("a replacement worktree registration was left in place (run=%s, key=%s)", at.file.runId, key);
      }
    }
    await dropAdminPin(at, key, signal);
    signal?.throwIfAborted();
    delete at.file.registrations[key];
    writeRunFile(at, at.file);
  }

  const answered = (args: readonly string[], result: Awaited<ReturnType<HostGit["run"]>>): string => {
    if (result.code !== 0) throw new Error(`git ${args[0] ?? ""} failed (${result.code}): ${result.stderr.trim().slice(0, 300)}`);
    return result.stdout;
  };
  const gitOut = async (cwd: string, args: readonly string[], call?: Parameters<HostGit["run"]>[2]): Promise<string> => answered(args, await git.run(cwd, args, { ...call, requiresFloor: true }));

  /**
   * Git in a folder of the run. Git writes where the folder's `.git` file points, and that file is text anyone could have put there:
   * before every call it must name, by its text, a registration in the repository found for the open project in this call, and that
   * name must still be held by the admin folder the record names. Git is then given that registration and the folder themselves, so
   * it never reads the `.git` file: one swapped after this check directs nothing.
   */
  function gitIn(at: Held, key: string, folder: OwnedDir): (args: readonly string[], call?: Parameters<HostGit["run"]>[2]) => ReturnType<HostGit["run"]> {
    return async (args, call) => git.run(folder.path, args, { ...call, worktree: ownWorktree(at, key, folder), requiresFloor: true });
  }

  function ownWorktree(at: Held, key: string, folder: OwnedDir): { gitDir: string; workTree: string } {
    const admin = holdWorktreeAdmin(key, folder, at.file.registrations[key], at.live, () => repoWorktrees(at));
    return { gitDir: admin.path, workTree: folder.path };
  }

  function holdWorktreeAdmin(key: string, folder: OwnedDir, registration: Registration | undefined, live: LiveRepo | undefined, getWorktrees: () => OwnedDir | undefined): OwnedDir {
    folder.check();
    const admin = vetRecordPath("link", exactText(folder.readFile(".git")) ?? "", live);
    const owned = admin === undefined || registration === undefined ? undefined : getWorktrees()?.child(basename(admin), registration.id);
    if (owned === undefined) throw new Error(`the ${key === JOIN_DIR ? "integration" : "stage"} worktree is not the run's own`);
    return owned;
  }

  /** The drivers to switch off for git in a folder of the run, read the way git reads its configuration there, under the same check. */
  async function driversIn(at: Held, key: string, folder: OwnedDir): ReturnType<HostGit["drivers"]> {
    return git.drivers(folder.path, ownWorktree(at, key, folder), { requiresFloor: true });
  }

  /**
   * Fills a folder git registered with nothing checked out. Git checks a worktree out as that worktree, where configuration the
   * project root never reads can name a driver, so its drivers are read there first; a filter required there alone (`required` are the
   * project root's) cannot be asked about the way `open` asks, and refuses the folder.
   */
  async function checkOut(at: Held, key: string, folder: OwnedDir, required: readonly string[], isCurrent?: () => boolean): Promise<void> {
    await assertRepository(at);
    const drivers = await driversIn(at, key, folder);
    if (drivers.requiredFilters.some(name => !required.includes(name))) throw new Error("a filter is required in the worktree alone");
    if (isCurrent?.() === false) throw new Error("the stage attempt is no longer current");
    answered(["reset"], await gitIn(at, key, folder)(["reset", "--hard", "-q"], { drivers: drivers.config }));
  }

  /** A folder is plain only when no folder from it up holds a `.git`: git failing to set a repository up, or having none to run, says
   * nothing of the ignore rules and index one there holds. */
  function plainOnly(root: string): { inWorkTree: false } {
    for (let dir = root; ; dir = dirname(dir)) {
      let found: boolean;
      try { found = lstatSync(join(dir, ".git"), { throwIfNoEntry: false }) !== undefined; } catch { found = true; }
      if (found) throw new Error("the folder lies in a repository git did not set up");
      if (dirname(dir) === dir || (plainCeiling !== undefined && samePath(dir, plainCeiling))) return { inWorkTree: false };
    }
  }

  /** The HEAD commit when `root` is the top level of a git work tree that has one; null for every other folder. */
  async function gitProject(root: string): Promise<{ baseCommit: string } | { inWorkTree: boolean }> {
    let top: Awaited<ReturnType<HostGit["run"]>>;
    try {
      top = await git.run(root, ["rev-parse", "--show-toplevel"], { exact: true });
    } catch (error) {
      if (error instanceof HostGitError && error.reason === "unavailable") return plainOnly(root);
      throw error;
    }
    if (top.code !== 0) return plainOnly(root);
    // A top level that cannot be found says nothing of the folder: it is not thereby a plain one, whose ignore rules nobody asks.
    if (!samePath(realpathSync.native(top.stdout.replace(/\r?\n$/u, "")), root)) return { inWorkTree: true };
    const head = await git.run(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    if (head.code === 0) return { baseCommit: head.stdout.trim() };
    // No commit yet only when HEAD names a branch git shows does not exist (exit 2, which always comes with its own message); any other
    // answer, a HEAD whose object is missing or no commit among them, is none.
    if (head.code === 1 && head.stdout === "" && head.stderr === "") {
      const branch = await git.run(root, ["symbolic-ref", "-q", "HEAD"], { exact: true });
      const ref = branch.stdout.slice(0, -1);
      if (branch.code === 0 && branch.stderr === "" && branch.stdout.endsWith("\n") && /^refs\/heads\/[^\n]+$/u.test(ref)) {
        const shown = await git.run(root, ["show-ref", "--exists", ref]);
        if (shown.code === 2 && shown.stdout === "") return { inWorkTree: true };
      }
    }
    throw new Error("git gave no answer for the project's HEAD");
  }

  async function usesFilter(root: string, filters: readonly string[]): Promise<boolean> {
    // The names go back to git as they came: a name that is no text would be asked about under another.
    const tracked = await gitOut(root, ["ls-files", "-z"], { exact: true });
    if (tracked === "") return false;
    const attributes = nul(await gitOut(root, ["check-attr", "-z", "--stdin", "filter"], { stdin: tracked, exact: true }));
    for (let index = 2; index < attributes.length; index += 3) if (filters.includes(attributes[index] ?? "")) return true;
    return false;
  }

  async function identityOf(root: string): Promise<boolean> {
    for (const key of ["user.name", "user.email"]) {
      const value = await git.run(root, ["config", "--get", key], { requiresFloor: true });
      if (value.code !== 0 || value.stdout.trim() === "") return false;
    }
    return true;
  }

  const trailers = (run: RunRef, stageId?: string): string => `Ave-Run: ${run.runId}\n${stageId !== undefined ? `Ave-Stage: ${stageId}\n` : ""}`;

  function ignoreRulesOf(at: Held): SeedRules["ignored"] {
    const root = at.live?.root;
    if (root === undefined || at.file.ignoreRules !== true) return undefined;
    return async (paths) => {
      const checked = await git.run(root, ["check-ignore", "-z", "--stdin"], { exact: true, stdin: paths.map(path => `${path}\0`).join("") });
      // Exit 1 with nothing written: none of them is ignored. Anything git writes to stderr, or any other exit, is no answer.
      if (checked.stderr !== "" || (checked.code === 1 ? checked.stdout !== "" : checked.code !== 0)) throw new Error("the project's ignore rules could not be read");
      return new Set(nul(checked.stdout));
    };
  }

  const seedRules = (ignored?: SeedRules["ignored"]): SeedRules => {
    return { sensitive, ...(ignored ? { ignored } : {}), ...(options.seedLimits ? { limits: options.seedLimits } : {}) };
  };

  /** The home is the project or lies inside it, or the project lies inside the home's `worktrees`: a run folder would be project content,
   * or the project a run folder. */
  function overlapsHome(root: string): boolean {
    const within = (outer: string, inner: string): boolean => { try { return realWithin(outer, inner); } catch { return false; } };
    return within(root, aveHome()) || within(worktreesRoot(), root);
  }

  /** A successful listing of the common-directory config proves which ref store it names. */
  async function refStoreOf(root: string, repo: NonNullable<WorkspaceRecord["repo"]>): Promise<"files" | "reftable" | "elsewhere" | undefined> {
    const deadline = performance.now() + TOOL_TIMEOUT_POLICY.stageWorkspaceGitMs;
    const common = holdDir(repo.gitDir, repo.id);
    const id = common.entryId("config", "single-link-file");
    if (id === undefined) return undefined;
    const read = await git.run(root, ["config", "--file", join(common.path, "config"), "--list", "-z"], { isolated: true, exact: true, requiresFloor: true, deadline });
    if (common.entryId("config", "single-link-file") !== id || performance.now() >= deadline) return undefined;
    if (read.code !== 0 || read.stderr !== "") return undefined;
    if (read.stdout === "") return "files";
    if (!read.stdout.endsWith("\0")) return undefined;
    let store: "files" | "reftable" | "elsewhere" = "files";
    for (const entry of read.stdout.slice(0, -1).split("\0")) {
      const newline = entry.indexOf("\n");
      const key = newline < 0 ? entry : entry.slice(0, newline);
      if (!/^[A-Za-z0-9-]+\.(?:[^\0\n]*\.)?[A-Za-z][A-Za-z0-9-]*$/u.test(key)) return undefined;
      if (key.toLowerCase() !== "extensions.refstorage") continue;
      if (newline < 0) return undefined;
      const value = entry.slice(newline + 1);
      if (value !== "files" && value !== "reftable") store = "elsewhere";
      else if (store !== "elsewhere") store = value;
    }
    return store;
  }

  /** The repository's common directory as it really is on disk, and which directory it is. */
  async function commonDirOf(cwd: string): Promise<NonNullable<WorkspaceRecord["repo"]>> {
    const gitDir = realpathSync.native((await gitOut(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], { exact: true })).replace(/\r?\n$/u, ""));
    const id = realDirId(gitDir);
    if (id === undefined) throw new Error("the repository's common directory is no real directory");
    return { gitDir, id };
  }

  /**
   * Which field of the record the open project or its repository does not answer to, asked of git and the disk right now. A project
   * root can come to lie in another repository (its own `.git` removed inside a parent's work tree); git would then act on that one.
   * Everything is asked of the open project; of the record only text and identities are compared. With no open project that the
   * record names, nothing is asked at all.
   */
  async function repositoryMismatch(at: Held): Promise<Mismatch | undefined> {
    const { project, repo } = at.file;
    if (project === undefined || repo === undefined) return undefined;
    const live = at.live;
    if (live === undefined) return { field: "project.root", side: "unverified" };
    delete live.gitDir;
    // A git whose hooks the floor is not proven to keep off is not run on the repository; the run waits for one that is.
    if (!(await git.floorHolds())) return { field: "git.hooks", side: "unverified" };
    // `live.root` is the caller's open project as `liveOf` (or `open`) read it from disk, not record text.
    // `project.id` and `repo.id` are plain ids, with no pin: a folder made anew may carry a reused one. That never widens what goes, as
    // the repository loses only a registration held by its pinned anchor and a ref the run recorded; an id that does not match only
    // leaves the repository as it is.
    let rootId: NodeId | undefined;
    // A root that cannot be read may still be the recorded one: nothing of the run is taken apart on that.
    try { rootId = realDirId(live.root, "known"); } catch { return { field: "project.id", side: "unverified" }; }
    if (rootId !== project.id) return { field: "project.id", side: "repo" };
    const now = await commonDirOf(live.root).catch(() => undefined);
    at.run.check();
    // Git gave no answer: that says nothing of the repository, and a run is not taken apart on it.
    if (now === undefined) return { field: "repo.gitDir", side: "unverified" };
    const gitDir = vetRecordPath("gitDir", repo.gitDir, { ...live, gitDir: now.gitDir });
    if (gitDir === undefined) return { field: "repo.gitDir", side: "unverified" };
    if (now.id !== repo.id) return { field: "repo.id", side: "repo" };
    const store = await refStoreOf(live.root, now).catch(() => undefined);
    at.run.check();
    if (store === undefined) return { field: "repo.refStorage", side: "unverified" };
    if (store === "elsewhere") return { field: "repo.refStorage", side: "repo" };
    live.gitDir = gitDir;
    return undefined;
  }

  /** Verify the open project's repository before using the run's worktree registrations. */
  async function assertRepository(at: Held): Promise<void> {
    const mismatch = await repositoryMismatch(at);
    if (mismatch !== undefined) throw new Error(`the repository is not the one the run was opened in (${mismatch.field})`);
  }

  function open(run: RunRef, projectRoot: string | undefined): ReturnType<StageWorkspaceProvider["open"]> {
    return serial(run.runId, () => openIn(run, projectRoot));
  }

  async function openIn(run: RunRef, projectRoot: string | undefined): ReturnType<StageWorkspaceProvider["open"]> {
    const refused = (code: Refusal): { ok: false; code: Refusal } => ({ ok: false, code });
    // A home whose privacy or read boundary could not be checked gets no workspace made in it.
    if (getAveHomePrivacyFailure() !== undefined) return refused("home-boundary-unverified");
    let project: WorkspaceRecord["project"];
    if (projectRoot !== undefined) {
      let root: string;
      try { root = realpathSync.native(projectRoot); } catch { return refused("workspace-unavailable"); }
      const id = realDirId(root);
      // A root that is no plain path gets no workspace: no later call would take the record's path for it.
      if (id === undefined || overlapsHome(root) || vetRecordPath("project", root, { root }) === undefined) return refused("workspace-unavailable");
      project = { root, id };
    }
    // Everything the record says of the project and its repository is read before anything is made.
    let gitRun: { baseCommit: string; branch: string; drivers: Awaited<ReturnType<HostGit["drivers"]>>; repo: NonNullable<WorkspaceRecord["repo"]> } | undefined;
    let ignoreRules = false;
    try {
      const found = project === undefined ? { inWorkTree: false } : await gitProject(project.root);
      if (project !== undefined && "baseCommit" in found) {
        if (!(await git.floorHolds())) return refused("git-unavailable");
        const drivers = await git.drivers(project.root, undefined, { requiresFloor: true });
        // A filter the repository requires for checkout is never run, so such a repository gets no git workspace.
        if (drivers.requiredFilters.length > 0 && await usesFilter(project.root, drivers.requiredFilters)) return refused("git-unavailable");
        const repo = await commonDirOf(project.root);
        // Refs a format keeps in a folder of its own choosing, a worktree's among them, are out of reach of the run's cleanup.
        const store = await refStoreOf(project.root, repo);
        if (store !== "files" && store !== "reftable") return refused("git-unavailable");
        // A repository directory that is no plain path gets no git workspace: no later call would take the record's path for it.
        if (vetRecordPath("gitDir", repo.gitDir, { root: project.root, gitDir: repo.gitDir }) === undefined) return refused("git-unavailable");
        gitRun = { baseCommit: found.baseCommit, branch: runBranch(run.runId), drivers, repo };
      } else ignoreRules = "inWorkTree" in found && found.inWorkTree;
    } catch {
      return refused(project !== undefined ? "git-unavailable" : "workspace-unavailable");
    }
    if (project !== undefined && realDirId(project.root) !== project.id) return refused("workspace-unavailable");

    const root = project === undefined ? undefined : process.platform === "win32" ? project.root.toLowerCase() : project.root;
    const runRoot = runRootOf(aveHome(), root, run.itemId, run.runId);
    // Each level is made on its own in the level above it, which is still the directory it was: a link would put the run somewhere else.
    let chain: Pick<Held, "project" | "run">;
    try {
      const worktrees = holdDir(aveHome()).ensure(WORKTREES_DIR);
      const made = (): typeof chain | undefined => {
        const project = worktrees.ensure(basename(dirname(runRoot)));
        try { return { project, run: project.make(basename(runRoot)) }; } catch (error) {
          if (!(error instanceof OwnedFsError) || (error.reason !== "exists" && error.reason !== "moved")) throw error;
          // Only the project folder may have gone: a level above it that is no longer the one that was held ends the call.
          worktrees.check();
          return undefined;
        }
      };
      // The project folder is shared: another run's release, in this or another process, removes it once it is empty. It is then made
      // again in the same `worktrees` of the same home.
      const held = made() ?? made();
      if (held === undefined) return refused("workspace-unavailable");
      chain = held;
    } catch {
      return refused("home-boundary-unverified");
    }
    let self: FolderId;
    // The pin is made before the record: no record is written for a folder nothing pins.
    try { self = await chain.run.anchor(RUN_MARK, runPin({ runRoot, ...chain })); } catch (error) {
      await chain.project.remove(basename(runRoot), chain.run.id).catch(() => undefined);
      await dropPin(chain.project, runPin({ runRoot, ...chain }).name).catch(() => undefined);
      return refused(noLink(error) ? "volume-unsupported" : "workspace-unavailable");
    }
    const file: WorkspaceRecord = {
      v: 2, runId: run.runId, itemId: run.itemId, kind: gitRun !== undefined ? "git" : "folder", self, removalEvidence: true,
      ...(project !== undefined ? { project } : {}),
      ...(gitRun !== undefined ? { repo: gitRun.repo, branch: gitRun.branch, baseCommit: gitRun.baseCommit } : ignoreRules ? { ignoreRules: true } : {}),
      refs: [], registrations: {}, stages: {}, joins: {}, out: {},
    };
    // The project is the one this call was given, as it is on disk.
    const at: Held = { runRoot, file, ...chain, ...(project !== undefined ? { live: { root: project.root } } : {}) };
    let recorded = false;
    try {
      writeRunFile(at, file);
      recorded = true;
      if (project === undefined || gitRun === undefined) {
        const out = at.run.make(OUT_DIR);
        file.outDir = out.id;
        recordCreation(at, OUT_DIR, out);
        writeRunFile(at, file);
        roots.set(basename(runRoot), runRoot);
        return { ok: true, workspace: { kind: "folder", runRoot, outputDir: join(runRoot, OUT_DIR) } };
      }
      const { branch, baseCommit } = gitRun;
      const joined = at.run.make(JOIN_DIR);
      file.joinDir = joined.id;
      recordCreation(at, JOIN_DIR, joined);
      writeRunFile(at, file);
      const ref = `refs/heads/${branch}`;
      await assertRepository(at);
      const creation = randomUUID();
      file.refs = [{ name: ref, creation }];
      writeRunFile(at, file);
      // Git records the receipt as part of the create-only ref update, even when repository reflogs are disabled.
      const created = await git.run(project.root, ["update-ref", "--no-deref", "--create-reflog", "-m", creation, END_OF_OPTIONS, ref, baseCommit, ""],
        { drivers: ["-c", "committer.name=Ave", "-c", "committer.email=ave@localhost"], requiresFloor: true });
      if (created.code !== 0) throw new Error("the run's branch is taken");
      file.refs = [{ name: ref, oid: baseCommit }];
      writeRunFile(at, file);
      await assertRepository(at);
      joined.check();
      const added = await git.run(project.root, ["worktree", "add", "--no-checkout", END_OF_OPTIONS, joined.path, branch], { drivers: [...gitRun.drivers.config, ...ABSOLUTE_LINKS], requiresFloor: true }).catch(() => undefined);
      if (await recordRegistration(at, JOIN_DIR, at.run.child(JOIN_DIR, joined.id)) === undefined || added?.code !== 0) throw new Error("the integration worktree was not made");
      joined.check();
      await checkOut(at, JOIN_DIR, joined, gitRun.drivers.requiredFilters);
      joined.check();
      if (answered(["symbolic-ref"], await gitIn(at, JOIN_DIR, joined)(["symbolic-ref", "-q", "HEAD"])).trim() !== ref) throw new Error("the integration worktree is not on the run's branch");
      roots.set(basename(runRoot), runRoot);
      return { ok: true, workspace: { kind: "git", runRoot, branch, baseCommit } };
    } catch (error) {
      // What this call made goes the way a release takes it, by the record as far as it was written; a folder that got no record is
      // still the directory this call made.
      if (recorded) await releaseIn(at, "all", "drop", run.provisional === true).catch(() => undefined);
      else await at.project.remove(basename(runRoot), at.run.id).catch(() => undefined);
      roots.delete(basename(runRoot));
      return refused(noLink(error) ? "volume-unsupported" : project !== undefined ? "git-unavailable" : "workspace-unavailable");
    }
  }

  const creationRecord = (at: Held, name: string): string => `${basename(at.runRoot)}.${name}.created`;
  function creationIdentity(at: Held, dir: OwnedDir): string | undefined {
    dir.check();
    const { dev, ino, birthtimeNs } = lstatSync(dir.path, { bigint: true });
    if ([dev, ino].join(":") !== dir.id) throw new OwnedFsError("changed", "the folder changed during the creation check");
    if (birthtimeNs <= 0n) return undefined;
    return JSON.stringify([at.file.self, dir.id, String(birthtimeNs)]);
  }

  function recordCreation(at: Held, name: string, dir: OwnedDir): void {
    const identity = creationIdentity(at, dir);
    if (identity !== undefined) at.project.writeFileAtomic(creationRecord(at, name), identity);
  }

  function hasCreationRecord(at: Held, name: string, dir: OwnedDir): boolean {
    const receipt = exactText(at.project.readFile(creationRecord(at, name)));
    return receipt !== undefined && receipt === creationIdentity(at, dir);
  }

  async function clearCreationRecord(at: Held, name: string, signal: AbortSignal): Promise<void> {
    const receipt = creationRecord(at, name);
    const id = at.project.entryId(receipt, "single-link-file");
    if (id !== undefined) await at.project.remove(receipt, id, "verify-reparse", signal);
  }

  const stagePin = (at: Held, stageId: string): Pin => ({ dir: at.project, name: stagePinOf(basename(at.runRoot), stageId) });
  const removalReceipt = (stageId: string): string => `_remove-${stageId}.json`;
  const receiptText = (at: Held, pending: PendingStageRemoval): string =>
    JSON.stringify([ownerOf(at.file), pending.name, pending.id, pending.repo, ...(pending.registration === undefined ? [] : [pending.registration])]);
  async function clearReceipt(at: Held, name: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const id = at.run.entryId(name, "single-link-file");
    if (id !== undefined) await at.run.remove(name, id, "verify-reparse", signal);
  }

  /** A stop after a stage row was deleted, before its receipt was unlinked, leaves the receipt of a finished removal. It is unlinked as
   * one file, and only while it is this record's and no stage row names it. */
  async function clearCompletedReceipts(at: Held, signal: AbortSignal): Promise<void> {
    for (const name of at.run.list()) {
      const stageId = /^_remove-(.+)\.json$/u.exec(name)?.[1];
      if (stageId === undefined || !isStageId(stageId) || at.file.stages[stageId] !== undefined) continue;
      let owner: unknown;
      try { owner = (JSON.parse(exactText(at.run.readFile(name)) ?? "") as unknown[])[0]; } catch { continue; }
      if (owner === ownerOf(at.file)) await clearReceipt(at, name, signal);
    }
  }

  async function anchorStage(at: Held, stageId: string, stage: OwnedDir): Promise<void> {
    const entry = at.file.stages[stageId];
    if (entry === undefined || entry.removalAnchor !== undefined) return;
    const marker = stageMarkerOf(at.file.runId, stageId);
    if (stage.entryId(marker) !== undefined) throw new OwnedFsError("exists", "the stage anchor name is taken");
    // The pin retains the empty marker's identity after the stage loses its name. Its contents carry no authority.
    entry.removalAnchor = await stage.anchor(marker, stagePin(at, stageId));
  }

  function stageOwnership(at: Held, stageId: string, entry: StageEntry): FolderId | undefined {
    if (entry.removalAnchor !== undefined || entry.ready || entry.dir === undefined) return entry.removalAnchor;
    // A stop after the pin was published can precede the run-record write.
    const pin = stagePin(at, stageId);
    if (pin.dir.entryId(pin.name) === undefined) return undefined;
    return at.run.child(stageDirName(stageId), entry.dir)?.mark(stageMarkerOf(at.file.runId, stageId), pin);
  }

  function heldStage(at: Held, stageId: string, identity: FolderId, anchored: boolean): OwnedDir | undefined {
    const stage = at.run.child(stageDirName(stageId), identity);
    if (stage !== undefined && anchored && stage.mark(stageMarkerOf(at.file.runId, stageId), stagePin(at, stageId)) !== identity) {
      throw new OwnedFsError("changed", "the stage has no matching ownership anchor");
    }
    return stage;
  }

  /** A stage held by its persisted directory ID alone, as on main: any stage of a record from before stage pins, and a Git stage of a
   * later record that stopped before its pin was published. */
  function unpinnedStageId(at: Held, stageId: string, entry: StageEntry): NodeId | undefined {
    if (entry.dir === undefined || entry.removalAnchor !== undefined || entry.pendingRemoval !== undefined) return undefined;
    if (at.file.removalEvidence === true && (at.file.kind !== "git" || entry.ready)) return undefined;
    const pin = stagePin(at, stageId);
    return pin.dir.entryId(pin.name) === undefined ? entry.dir : undefined;
  }

  async function removeStage(at: Held, stageId: string, repo = true): Promise<void> {
    const { file } = at;
    const { signal } = removalAbort;
    signal.throwIfAborted();
    const name = stageDirName(stageId);
    const entry = file.stages[stageId];
    if (entry === undefined) return;
    if (entry.pendingRemoval !== undefined) {
      if (!await retryStageRemoval(at, stageId, entry.pendingRemoval, repo ? "verify" : "skip") || file.stages[stageId] !== undefined) {
        throw new Error("stage workspace removal is pending");
      }
      return;
    }
    const unpinned = unpinnedStageId(at, stageId, entry);
    // As on main, a record without removal evidence whose row has no directory ID yet names its folder by name alone.
    const byName = at.file.removalEvidence !== true && entry.dir === undefined && entry.removalAnchor === undefined;
    const current = at.run.entryId(name);
    const identity = stageOwnership(at, stageId, entry);
    if (current !== undefined && unpinned === undefined && !byName && (identity === undefined || heldStage(at, stageId, identity, true) === undefined)) {
      throw new OwnedFsError("changed", "the stage has no matching ownership anchor");
    }
    if (repo && file.kind === "git") {
      await assertRepository(at);
      if (unpinned !== undefined) {
        if (unpinnedStageId(at, stageId, entry) !== unpinned) throw new OwnedFsError("changed", "the stage ownership pin changed");
        await recordRegistration(at, stageId, at.run.child(name, unpinned), signal);
      }
      if (identity !== undefined && file.registrations[stageId] === undefined && heldStage(at, stageId, identity, true)?.entryId(".git") !== undefined) {
        throw new OwnedFsError("changed", "the stage registration was not published");
      }
      signal.throwIfAborted();
      const registration = file.registrations[stageId];
      if (registration !== undefined) ownRegistration(at, stageId, registration);
    }
    if (unpinned !== undefined || (byName && current !== undefined)) {
      if (unpinnedStageId(at, stageId, entry) !== unpinned) throw new OwnedFsError("changed", "the stage ownership pin changed");
      // Without a stage pin, remove by the persisted directory ID and any reciprocal Git registration.
      await at.run.remove(name, unpinned, "verify-reparse", signal);
      entry.ready = false;
      delete entry.dir;
      writeRunFile(at, file);
    }
    if (identity === undefined) {
      if (repo) await removeRegistration(at, stageId, signal);
      signal.throwIfAborted();
      await clearCreationRecord(at, name, signal);
      delete file.stages[stageId];
      writeRunFile(at, file);
      return;
    }
    const registration = file.registrations[stageId];
    const pending: PendingStageRemoval = { name, id: identity, repo,
      ...(registration === undefined ? {} : { registration: JSON.stringify(registration) }) };
    // Both receipts must agree on the deletion before the first removal reaches the stage.
    at.run.writeFileAtomic(removalReceipt(stageId), receiptText(at, pending));
    entry.removalAnchor = identity;
    entry.ready = false;
    entry.sealed = false;
    entry.pendingRemoval = pending;
    try {
      writeRunFile(at, file);
    } catch (error) {
      if (isCommittedAtomicWriteError(error)) schedulePendingRemovals(at);
      throw error;
    }
    try {
      if (!await retryStageRemoval(at, stageId, pending, "verified")) throw new Error("stage workspace removal is pending");
    } catch (error) {
      schedulePendingRemovals(at);
      throw error;
    }
  }

  function schedulePendingRemovals(seen: Held): void {
    for (const [stageId, entry] of Object.entries(seen.file.stages)) {
      const pending = entry.pendingRemoval;
      if (pending === undefined) continue;
      const key = JSON.stringify([seen.runRoot, ownerOf(seen.file), stageId, pending.id]);
      removals.schedule(key, () => serial(seen.file.runId, async () => {
        if (disposed) return true;
        if (seen.project.entryId(basename(seen.runRoot)) !== seen.run.id) return true;
        const file = readRunFile(seen);
        if (file === null) return false;
        if (ownerOf(file) !== ownerOf(seen.file)) return true;
        const current = file.stages[stageId]?.pendingRemoval;
        if (current === undefined || current.id !== pending.id) return true;
        return retryStageRemoval({ ...seen, file }, stageId, current);
      }).catch((error: unknown) => {
        if (disposed) return true;
        log.warn("deferred stage workspace removal could not finish (run=%s, stage=%s): %s", seen.file.runId, stageId, (error as Error).message);
        return false;
      }), seen.live !== undefined);
    }
  }

  async function retryStageRemoval(at: Held, stageId: string, pending: PendingStageRemoval, repository: "verify" | "verified" | "skip" = "verify"): Promise<boolean> {
    const { signal } = removalAbort;
    const entry = at.file.stages[stageId];
    const receipt = removalReceipt(stageId);
    const hasReceipt = exactText(at.run.readFile(receipt)) === receiptText(at, pending);
    let matches = false;
    let retired = false;
    const pin = stagePin(at, stageId);
    if (entry?.removalAnchor === pending.id && hasReceipt) {
      try {
        retired = hasRetiredFolder(pending.id, pin);
        if (!retired) heldStage(at, stageId, pending.id, true);
        matches = true;
      } catch (error) {
        if (!(error instanceof OwnedFsError) || error.reason !== "changed") throw error;
      }
    }
    if (!matches) {
      // An unfinished registration remains discoverable when stage ownership cannot be verified.
      if (pending.registration !== undefined) return false;
      if (hasReceipt) await clearReceipt(at, receipt, signal);
      signal.throwIfAborted();
      delete at.file.stages[stageId]?.pendingRemoval;
      writeRunFile(at, at.file);
      log.warn("deferred stage workspace removal dropped because its identity changed (run=%s, stage=%s)", at.file.runId, stageId);
      return true;
    }
    if (pending.repo && pending.registration !== undefined && repository === "skip") return false;
    const repo = pending.repo && repository !== "skip";
    if (repo && at.file.kind === "git") {
      if (at.live === undefined) return false;
      if (repository === "verify") await assertRepository(at);
      const registration = at.file.registrations[stageId];
      if (registration !== undefined) {
        if (pending.registration !== JSON.stringify(registration)) {
          throw new OwnedFsError("changed", "the registration has no matching removal receipt");
        }
        if (!retired || at.run.entryId(pending.name) === undefined) ownRegistration(at, stageId, registration);
      } else if (pending.registration !== undefined) {
        log.warn("the stage registration record is absent (run=%s, stage=%s)", at.file.runId, stageId);
      }
    }
    if (disposed) return true;
    await at.run.remove(pending.name, pending.id, "verify-reparse", signal, pin);
    signal.throwIfAborted();
    if (at.run.entryId(pending.name) !== undefined) {
      log.warn("a replacement stage workspace was left in place (run=%s, stage=%s)", at.file.runId, stageId);
      if (pending.repo && pending.registration !== undefined) throw new OwnedFsError("changed", "the registration points at a folder the run did not make");
    }
    if (repo) await removeRegistration(at, stageId, signal);
    signal.throwIfAborted();
    delete at.file.stages[stageId];
    writeRunFile(at, at.file);
    await dropPin(pin.dir, pin.name, undefined, signal);
    await clearCreationRecord(at, pending.name, signal);
    await clearReceipt(at, receipt, signal);
    return true;
  }

  async function hasLfsPointers(scan: ReturnType<typeof gitIn>, held: OwnedDir, head: string, tracked: readonly string[], isCurrent: () => boolean): Promise<boolean> {
    const args = ["check-attr", "-z", "--stdin", `--source=${head}`, "filter"];
    let found = false;
    for (const paths of chunked(tracked, 4096)) {
      if (!isCurrent()) return false;
      const fields = answered(args, await scan(args, { stdin: `${paths.join(NUL)}${NUL}`, exact: true })).split(NUL);
      if (fields.length !== paths.length * 3 + 1 || fields.at(-1) !== "") throw new Error("Git returned incomplete filter attributes");
      for (const [index, path] of paths.entries()) {
        if (!isCurrent()) return false;
        const field = index * 3;
        if (fields[field] !== path || fields[field + 1] !== "filter") throw new Error("Git returned unexpected filter attributes");
        if (!found && fields[field + 2] === "lfs" && await isLfsPointer(held, path)) found = true;
      }
    }
    return found;
  }

  /** Discover the open project's common directory without starting Git on unverified metadata. */
  function holdScanRepository(project: OwnedDir, repo: NonNullable<WorkspaceRecord["repo"]>): OwnedDir {
    project.check();
    const marker = realpathSync.native(join(project.path, ".git"));
    let admin = marker;
    if (lstatSync(marker).isFile()) {
      const gitfile = holdDir(dirname(marker)).readFile(basename(marker));
      const link = /^gitdir: ([^\r\n\0]+)\r?\n?$/u.exec(exactText(gitfile) ?? "")?.[1];
      if (link === undefined) throw new Error("Git project link could not be verified");
      admin = realpathSync.native(resolve(project.path, link));
    }
    const gitDir = holdDir(admin);
    const routing = exactText(gitDir.readFile("commondir"))?.replace(/\r?\n$/u, "");
    if (routing !== undefined && (routing === "" || /[\r\n\0]/u.test(routing))) throw new Error("Git common directory could not be verified");
    const common = routing === undefined ? gitDir.path : realpathSync.native(resolve(gitDir.path, routing));
    const path = vetRecordPath("gitDir", repo.gitDir, { root: project.path, gitDir: common });
    if (path === undefined) throw new Error("Git repository could not be verified");
    return holdDir(path, repo.id);
  }

  async function scanLfsPointers(at: Held, stageId: string, held: OwnedDir, isCurrent: () => boolean, checkoutHead?: string): Promise<Pick<StageWorkspace, "gitLfsPointerFiles" | "gitLfsScanWarning">> {
    try {
      const { live, file: { project, repo } } = at;
      if (live === undefined || project === undefined || repo === undefined) throw new Error("Git repository could not be verified");
      const projectDir = holdDir(live.root, project.id);
      const common = holdScanRepository(projectDir, repo);
      const objectDirectory = common.existing("objects");
      if (objectDirectory === undefined) throw new Error("Git object directory could not be verified");
      // Git can load alternates from disk even with isolated metadata and transport disabled.
      const hasLocalObjects = (objects: OwnedDir): boolean => {
        const info = objects.existing("info");
        return info?.entryId("alternates") === undefined && info?.entryId("http-alternates") === undefined;
      };
      if (!hasLocalObjects(objectDirectory)) return { gitLfsScanWarning: GIT_LFS_SCAN_WARNING };
      const runScanGit = (gitDir: OwnedDir, commonDir: OwnedDir, objects: OwnedDir, workTree?: OwnedDir): ReturnType<typeof gitIn> => (args, call) => git.run(workTree?.path ?? gitDir.path, args, {
        ...call, requiresFloor: true,
        repository: { gitDir: gitDir.path, commonDir: commonDir.path, objectDirectory: objects.path, workTree: workTree?.path },
        canLaunch: () => {
          projectDir.check();
          gitDir.check();
          commonDir.check();
          workTree?.check();
          return hasLocalObjects(objects);
        },
      });
      const headArgs = ["rev-parse", "--verify", END_OF_OPTIONS, "HEAD^{commit}"];
      let head = checkoutHead;
      if (head === undefined) {
        const admin = holdWorktreeAdmin(stageId, held, at.file.registrations[stageId], { root: live.root, gitDir: common.path }, () => common.existing("worktrees"));
        head = answered(headArgs, await runScanGit(admin, common, objectDirectory, held)(headArgs)).trim();
      }
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(head)) throw new Error("Git checkout commit could not be verified");
      // Git always consults info/attributes in its common directory. Give this scan its own metadata and share only the object store.
      const scratch = at.run.makeTemp(".lfs-scan-");
      try {
        const init = ["init", "--bare", "--template=", `--object-format=${head.length === 64 ? "sha256" : "sha1"}`];
        answered(init, await runScanGit(scratch, scratch, scratch.make("objects"))(init));
        const emptyName = "empty-attributes";
        scratch.writeFileAtomic(emptyName, "");
        const readTree = runScanGit(scratch, scratch, objectDirectory, held);
        const scan: ReturnType<typeof gitIn> = (args, call) => readTree(args, { ...call, committedAttributes: { emptyFile: join(scratch.path, emptyName) } });
        const list = ["ls-tree", "-r", "--name-only", "-z", END_OF_OPTIONS, head];
        const tracked = nul(answered(list, await scan(list, { exact: true })))
          .filter(path => isRecordFilePath(path) && !sensitive(join(held.path, path)));
        return await hasLfsPointers(scan, held, head, tracked, isCurrent) ? { gitLfsPointerFiles: true } : {};
      } finally {
        await at.run.remove(basename(scratch.path), scratch.id);
      }
    } catch {
      // A missing or undecodable scan is unknown. The checkout is usable and the run carries a warning.
      return { gitLfsScanWarning: GIT_LFS_SCAN_WARNING };
    }
  }

  async function prepareGit(at: Held, stage: TemplateStage, held: OwnedDir, isCurrent: () => boolean): Promise<Refusal | null> {
    const { file } = at;
    const root = at.live?.root;
    if (root === undefined || file.branch === undefined) return "workspace-unavailable";
    try {
      const drivers = await git.drivers(root, undefined, { requiresFloor: true });
      const head = (await gitOut(root, ["rev-parse", "--verify", END_OF_OPTIONS, `refs/heads/${file.branch}^{commit}`])).trim();
      // The stage folder is the host's own before git fills it, and still that folder each time something is removed from it.
      await assertRepository(at);
      if (!isCurrent()) {
        await anchorStage(at, stage.id, held);
        writeRunFile(at, file);
        return "workspace-unavailable";
      }
      held.check();
      const added = await git.run(root, ["worktree", "add", "--detach", "--no-checkout", END_OF_OPTIONS, held.path, head], { drivers: [...drivers.config, ...ABSOLUTE_LINKS], requiresFloor: true }).catch(() => undefined);
      removalAbort.signal.throwIfAborted();
      // Git requires an empty directory for add. Publish the pin as soon as it returns, before registration or checkout.
      await anchorStage(at, stage.id, held);
      writeRunFile(at, file);
      if (await recordRegistration(at, stage.id, at.run.child(stageDirName(stage.id), held.id)) === undefined || added?.code !== 0) throw new Error("the stage worktree was not made");
      if (!isCurrent()) return "workspace-unavailable";
      held.check();
      await checkOut(at, stage.id, held, drivers.requiredFilters, isCurrent);
      if (!isCurrent()) return "workspace-unavailable";
      held.check();
      // A tracked secret file is not handed to a stage. It is found, and then removed, by its name: one that is no text is neither.
      const inStage = gitIn(at, stage.id, held);
      const tracked = nul(answered(["ls-files"], await inStage(["ls-files", "-z"], { exact: true })));
      held.check();
      for (const path of tracked) {
        if (!isCurrent()) return "workspace-unavailable";
        if (!sensitive(join(held.path, path))) continue;
        const segments = path.split("/");
        await held.walk(segments.slice(0, -1))?.remove(segments.at(-1) as string);
      }
      if (!isCurrent()) return "workspace-unavailable";
      const link = exactText(held.readFile(".git"));
      if (link === undefined) throw new Error("the stage folder has no worktree link");
      const entry = file.stages[stage.id];
      if (entry?.removalAnchor === undefined || heldStage(at, stage.id, entry.removalAnchor, true) === undefined) {
        throw new OwnedFsError("changed", "the stage ownership pin did not survive checkout");
      }
      Object.assign(entry, { ready: true, base: head, link });
      writeRunFile(at, file);
      return null;
    } catch (error) {
      if (disposed) return "workspace-unavailable";
      try {
        await anchorStage(at, stage.id, held);
        writeRunFile(at, file);
      } catch { /* a stage without persisted ownership stays in place */ }
      await removeStage(at, stage.id).catch(() => undefined);
      return noLink(error) ? "volume-unsupported" : "git-unavailable";
    }
  }

  async function prepareFolder(at: Held, stage: TemplateStage, target: OwnedDir, isCurrent: () => boolean): Promise<Refusal | null> {
    const { runRoot, file } = at;
    const inputs = stage.inputFiles ?? [];
    if (file.project === undefined && inputs.some(input => input.from === "project")) return "inputs-need-project";
    const seeded: Record<string, string> = {};
    let files = 0;
    let bytes = 0;
    const limits = options.seedLimits ?? { files: MAX_SEED_FILES, bytes: MAX_SEED_BYTES };
    const root = at.live?.root;
    const plain = root !== undefined && file.ignoreRules !== true ? plainFolderIgnore(git, runRoot, root, { check: () => at.run.check(), makeTemp: () => at.run.makeTemp(IGNORE_PREFIX), remove: scratch => at.run.remove(basename(scratch.path), scratch.id) }, options.nameReader) : undefined;
    try {
      for (const input of inputs) {
        if (!isCurrent()) return "workspace-unavailable";
        let source: SourceRoot;
        let paths: string[];
        let expect: Map<string, string> | undefined;
        if (input.from === "project") {
          // The folder that is listed is the one the files are then read from: the caller's open project, not the record's path.
          const project = file.project as NonNullable<WorkspaceRecord["project"]>;
          // A project whose protected names are unresolved after a sandboxed run seeds nothing.
          if (root === undefined || realDirId(root) !== project.id || !isHostWorkspaceConsumable(root)) return "seed-unreadable";
          source = { path: root, id: project.id };
          const listed = await listSeedFiles(root, input.paths, seedRules(plain?.ignored ?? ignoreRulesOf(at)));
          if (!listed.ok) return listed.code;
          paths = listed.files.map(entry => entry.path);
          files += listed.files.length;
          bytes += listed.files.reduce((sum, entry) => sum + entry.size, 0);
        } else {
          // That stage's collected files, as they are in the output folder now.
          const out = outOf(at);
          if (out === undefined) return "seed-unreadable";
          source = out;
          paths = Object.entries(file.out).filter(([, owner]) => owner.stageId === input.stageId).map(([path]) => path);
          expect = new Map(paths.map(path => [path, file.out[path]?.sha256 ?? ""]));
          files += paths.length;
          bytes += paths.reduce((sum, path) => sum + (file.out[path]?.size ?? 0), 0);
        }
        if (files > limits.files || bytes > limits.bytes) return "seed-too-large";
        if (!isCurrent()) return "workspace-unavailable";
        for (const copied of await copySeedFiles(source, target, paths, expect, input.from === "project")) seeded[copied.path] = copied.sha256;
      }
    } catch {
      return "seed-unreadable";
    } finally {
      await plain?.done();
    }
    if (!isCurrent()) return "workspace-unavailable";
    if (root !== undefined && inputs.some(input => input.from === "project") && !isHostWorkspaceConsumable(root)) return "seed-unreadable";
    const entry = file.stages[stage.id];
    if (entry?.removalAnchor === undefined) return "workspace-unavailable";
    try {
      if (heldStage(at, stage.id, entry.removalAnchor, true) === undefined) return "workspace-unavailable";
    } catch {
      return "workspace-unavailable";
    }
    Object.assign(entry, { ready: true, seeded, outputs: stage.outputs ?? ["**"] });
    writeRunFile(at, file);
    return null;
  }

  function prepare(run: RunRef, stage: TemplateStage, attempt: number, isCurrent: () => boolean = () => true): ReturnType<StageWorkspaceProvider["prepare"]> {
    return serial(run.runId, async () => {
      const unavailable = { ok: false as const, code: "workspace-unavailable" as const };
      if (!isCurrent()) return unavailable;
      const found = locate(run);
      // `_join`, `_out` and the run record are the host's; nothing but a stage id names a stage folder.
      if (!found || !isStageId(stage.id) || found.file.wholeRemoval !== undefined) return unavailable;
      const { file } = found;
      const name = stageDirName(stage.id);
      const existing = file.stages[stage.id];
      if (existing?.pendingRemoval !== undefined) return unavailable;
      const ready = async (dir: OwnedDir, entry: StageEntry, checkoutHead?: string) => {
        const lfs = file.kind === "git" ? await scanLfsPointers(found, stage.id, dir, isCurrent, checkoutHead) : {};
        if (!isCurrent()) return unavailable;
        dir.check();
        if (entry.gitLfsPointerFiles !== lfs.gitLfsPointerFiles) {
          if (lfs.gitLfsPointerFiles) entry.gitLfsPointerFiles = true;
          else delete entry.gitLfsPointerFiles;
          writeRunFile(found, file);
        }
        return { ok: true as const, workspace: {
          root: dir.path, kind: file.kind, ...(entry.base !== undefined && { baseCommit: entry.base }), ...lfs,
        } };
      };
      let there: OwnedDir | undefined;
      if (existing?.ready === true && existing.dir !== undefined) {
        try { there = heldStage(found, stage.id, existing.removalAnchor ?? existing.dir, existing.removalAnchor !== undefined); } catch { /* checked below */ }
      }
      if (existing !== undefined && there !== undefined) {
        // The same folder again: a repeated call, or a rerun after `Request changes`.
        if (existing.attempt !== attempt) {
          Object.assign(existing, { attempt, sealed: false, manifest: undefined });
          writeRunFile(found, file);
        }
        return ready(there, existing);
      }
      // A git run with no open project that its record names gets nothing made: no step in its repository could be taken.
      if (file.kind === "git" && found.live === undefined) return unavailable;
      // A folder nobody recorded is not the provider's to replace; neither is one that cannot be asked about.
      try {
        if (existing === undefined && found.run.entryId(name) !== undefined) return unavailable;
      } catch {
        return unavailable;
      }
      let entry: StageEntry | undefined;
      let held: OwnedDir;
      try {
        if (existing !== undefined) await removeStage(found, stage.id);
        if (!isCurrent()) return unavailable;
        entry = { ready: false, attempt };
        file.stages[stage.id] = entry;
        writeRunFile(found, file);
        held = found.run.make(name);
        entry.dir = held.id;
        if (file.kind === "folder") await anchorStage(found, stage.id, held);
        writeRunFile(found, file);
      } catch {
        // An entry that got no folder names nothing: what may hold its name is not the run's.
        if (entry !== undefined && entry.dir === undefined) {
          delete file.stages[stage.id];
          try { writeRunFile(found, file); } catch { /* the next call reads what is on disk */ }
        }
        return unavailable;
      }
      const refused = file.kind === "git" ? await prepareGit(found, stage, held, isCurrent) : await prepareFolder(found, stage, held, isCurrent);
      if (refused !== null || !isCurrent()) {
        if (file.stages[stage.id] !== undefined) await removeStage(found, stage.id).catch(() => undefined);
        return { ok: false, code: refused ?? unavailable.code };
      }
      const prepared = await ready(held, entry, entry.base);
      if (!prepared.ok) await removeStage(found, stage.id).catch(() => undefined);
      return prepared;
    });
  }

  async function sealGit(run: RunRef, at: Held, stageId: string, entry: StageEntry, stage: OwnedDir): Promise<{ ok: true; sealCommit?: string } | { ok: false; code: Refusal }> {
    const root = at.live?.root;
    const dir = stage.path;
    // The worktree link decides which repository the host's git writes to; a changed one is not followed.
    if (root === undefined || entry.base === undefined || exactText(stage.readFile(".git")) !== entry.link) return { ok: false, code: "workspace-unavailable" };
    if (!(await identityOf(root))) return { ok: false, code: "identity-missing" };
    await assertRepository(at);
    const drivers = (await driversIn(at, stageId, stage)).config;
    const inStage = gitIn(at, stageId, stage);
    const out = async (args: readonly string[], call?: Parameters<HostGit["run"]>[2]): Promise<string> => answered(args, await inStage(args, call));
    const marker = stageMarkerOf(run.runId, stageId);
    const excludePaths = entry.removalAnchor === undefined ? undefined : [marker];
    const ignorePathCase = excludePaths !== undefined && stage.entryId(marker.toUpperCase()) === stage.entryId(marker);
    if (excludePaths !== undefined) {
      // A marker committed by the stage would also enter the join through its history.
      const markerHistory = await out(["log", "--full-history", "-m", "-1", "--no-show-signature", "--format=%H", `${entry.base}..HEAD`], { drivers, paths: excludePaths, ignorePathCase });
      const markerInHead = nul(await out(["ls-tree", "--name-only", "-z", "HEAD"], { drivers, exact: true }))
        .some(path => (ignorePathCase ? path.toLowerCase() : path) === marker);
      if (markerHistory !== "" || markerInHead) return { ok: false, code: "workspace-unavailable" };
      await out(["rm", "-f", "--cached", "--ignore-unmatch"], { drivers, paths: excludePaths, ignorePathCase });
    }
    await out(["add", "-A"], { drivers, excludePaths, ignorePathCase });
    // A secret path never enters the commit, as a deletion (the host removed it) or as a new file.
    const staged = nul(await out(["diff", "--cached", "--name-only", "-z", "--no-ext-diff", "--no-textconv", "--no-renames", "HEAD"], { drivers, exact: true }));
    for (const paths of chunked(staged.filter(path => sensitive(join(dir, path))))) {
      await assertRepository(at);
      // Each is the one file that was checked: read as a pattern, a name would take other files out of the commit, or none.
      await out(["reset", "-q", "HEAD"], { drivers, paths });
    }
    const dirty = await inStage(["diff", "--cached", "--quiet", "--no-ext-diff", "--no-textconv", "HEAD"], { drivers });
    if (dirty.code !== 0) {
      await assertRepository(at);
      await out(["commit", "-q", "--no-verify", "--no-gpg-sign", "-m", `Stage ${stageId}\n\n${trailers(run, stageId)}`], { drivers });
    }
    const head = (await out(["rev-parse", "--verify", "HEAD^{commit}"])).trim();
    return head === entry.base ? { ok: true } : { ok: true, sealCommit: head };
  }

  async function sealFolder(entry: StageEntry, stage: OwnedDir, marker?: string): Promise<{ ok: true } | { ok: false; code: Refusal }> {
    const folds = marker !== undefined && stage.entryId(marker.toUpperCase()) === stage.entryId(marker);
    const ignored = marker === undefined ? undefined : async (paths: readonly string[]) =>
      new Set(paths.filter(path => (folds ? path.toLowerCase() : path) === marker));
    const listed = await listSeedFiles(stage.path, entry.outputs ?? ["**"], seedRules(ignored));
    if (!listed.ok) return listed;
    // A name the record cannot hold as a file's path would be hashed under another spelling and then make the whole record unreadable.
    if (!listed.files.every(item => isRecordFilePath(item.path))) return { ok: false, code: "seed-unreadable" };
    const manifest: OutputFile[] = [];
    for (const item of listed.files) manifest.push({ path: item.path, ...(await hashSeedFile(stage, item.path)) });
    entry.manifest = manifest;
    return { ok: true };
  }

  function seal(run: RunRef, stageId: string): ReturnType<StageWorkspaceProvider["seal"]> {
    return serial(run.runId, async () => {
      const found = locate(run);
      const entry = found?.file.stages[stageId];
      if (!found || found.file.wholeRemoval !== undefined || entry?.ready !== true || entry.dir === undefined) return { ok: false as const, code: "workspace-unavailable" as const };
      let stage: OwnedDir | undefined;
      try { stage = heldStage(found, stageId, entry.removalAnchor ?? entry.dir, entry.removalAnchor !== undefined); } catch { /* not the folder the record names */ }
      if (stage === undefined) return { ok: false as const, code: "workspace-unavailable" as const };
      const held = stage;
      // One seal per attempt: a repeated call returns it without another snapshot.
      if (entry.sealed === true) return { ok: true as const, ...(entry.sealCommit !== undefined ? { sealCommit: entry.sealCommit } : {}) };
      try {
        const marker = entry.removalAnchor === undefined ? undefined : stageMarkerOf(run.runId, stageId);
        const sealed: { ok: true; sealCommit?: string } | { ok: false; code: Refusal } = found.file.kind === "git" ? await sealGit(run, found, stageId, entry, held) : await sealFolder(entry, held, marker);
        if (!sealed.ok) return sealed;
        entry.sealed = true;
        if (sealed.sealCommit !== undefined) entry.sealCommit = sealed.sealCommit;
        writeRunFile(found, found.file);
        return sealed;
      } catch {
        return { ok: false as const, code: "workspace-unavailable" as const };
      }
    });
  }

  const conflictOf = (run: RunRef, joinId: string, reason: JoinConflict["reason"], files: ConflictFile[], bound: unknown, excerpt?: string): { ok: false; conflict: JoinConflict } => ({
    ok: false,
    conflict: { conflictHash: resultHashOf(canonicalWorkflowJson({ runId: run.runId, joinId, reason, files, bound })), reason, files, ...(excerpt ? { excerpt } : {}) },
  });

  async function integrateGit(run: RunRef, at: Held, joinId: string, stageIds: readonly string[], authority?: AbortSignal): ReturnType<StageWorkspaceProvider["integrate"]> {
    const { file } = at;
    const root = at.live?.root;
    const joined = file.joinDir === undefined ? undefined : at.run.child(JOIN_DIR, file.joinDir);
    if (root === undefined || joined === undefined) throw new Error("the run has no integration worktree");
    const seals = Object.fromEntries(stageIds.map(stageId => [stageId, file.stages[stageId]?.sealCommit ?? null]));
    if (stageIds.some(stageId => file.stages[stageId]?.sealed !== true)) throw new Error("a stage of the join is not sealed");
    if (!(await identityOf(root))) return conflictOf(run, joinId, "identity-missing", [], seals);
    // Every git call in the folder goes through `gitIn`; before each merge and abort the repository is asked again as well.
    await assertRepository(at);
    const drivers = (await driversIn(at, JOIN_DIR, joined)).config;
    const inJoin = gitIn(at, JOIN_DIR, joined);
    // A merge is in progress while MERGE_HEAD exists, and none only once git shows it does not (exit 2, with its own message); any other
    // answer is none, and nothing is taken from it.
    const merging = async (): Promise<boolean> => {
      const head = await inJoin(["show-ref", "--exists", "MERGE_HEAD"]);
      if (head.code === 0 && head.stdout === "" && head.stderr === "") return true;
      if (head.code === 2 && head.stdout === "") return false;
      throw new Error("git gave no answer whether a merge is in progress");
    };
    const unmerged = async (): Promise<string[]> => nul(answered(["diff"], await inJoin(["diff", "--name-only", "-z", "--diff-filter=U", "--no-ext-diff", "--no-textconv"], { drivers, exact: true })));
    /** The retry marker goes only once git aborted the merge, or has none. */
    const abort = async (): Promise<void> => {
      if (await merging()) {
        await assertRepository(at);
        answered(["merge"], await inJoin(["merge", "--abort"], { drivers }));
      }
      delete file.merging;
      writeRunFile(at, file);
    };
    if (await merging()) {
      if (file.merging === undefined) {
        // The user is in the middle of resolving here; their work is left exactly as it is.
        return conflictOf(run, joinId, "merge-conflict", (await unmerged()).map(path => ({ path, stageIds: [...stageIds] })), seals, "a merge is still in progress in the integration folder");
      }
    }
    if (file.merging !== undefined) await abort();
    for (const stageId of stageIds) {
      const sealCommit = file.stages[stageId]?.sealCommit;
      if (sealCommit === undefined) continue;
      // Already on the run branch: an earlier call merged it, or the user did while resolving.
      if ((await inJoin(["merge-base", "--is-ancestor", END_OF_OPTIONS, sealCommit, "HEAD"])).code === 0) continue;
      file.merging = sealCommit;
      writeRunFile(at, file);
      await assertRepository(at);
      // The run's authority goes to the launch itself, which checks it as it starts the process.
      const merged = await inJoin(["merge", "--no-edit", "--no-stat", "--no-verify", "--no-gpg-sign", "-m", `Collect stage ${stageId}\n\n${trailers(run, stageId)}`, END_OF_OPTIONS, sealCommit], { drivers, ...authority ? { signal: authority } : {} });
      if (merged.code !== 0) {
        // The files are read before the abort takes the merge state away; one that could not be read refuses the join.
        const paths = await unmerged().catch((error: unknown) => error as Error);
        const files: ConflictFile[] = [];
        let failed = paths instanceof Error ? paths : undefined;
        for (const path of paths instanceof Error ? [] : paths) {
          const touched = [stageId];
          for (const other of stageIds) {
            const entry = file.stages[other];
            if (other === stageId || entry?.sealCommit === undefined || entry.base === undefined) continue;
            const changed = await inJoin(["diff", "--quiet", "--no-ext-diff", "--no-textconv", END_OF_OPTIONS, entry.base, entry.sealCommit], { drivers, paths: [path] });
            if (changed.code === 1 && changed.stderr === "") touched.push(other);
            else if (changed.code !== 0 || changed.stderr !== "") failed ??= new Error("git could not tell which stages changed a conflicting file");
          }
          files.push({ path, stageIds: stageIds.filter(id => touched.includes(id)) });
        }
        await abort();
        if (failed !== undefined) throw failed;
        const said = (merged.stderr.trim() || merged.stdout.trim()).split(/\r?\n/u)[0]?.slice(0, 300);
        return conflictOf(run, joinId, "merge-conflict", files, seals, files.length === 0 ? said : undefined);
      }
      delete file.merging;
      writeRunFile(at, file);
    }
    return { ok: true };
  }

  async function integrateFolder(run: RunRef, at: Held, joinId: string, stageIds: readonly string[], authority?: AbortSignal): ReturnType<StageWorkspaceProvider["integrate"]> {
    const { file } = at;
    if (file.joins[joinId] === true) return { ok: true };
    if (stageIds.some(stageId => file.stages[stageId]?.sealed !== true)) throw new Error("a stage of the join is not sealed");
    const out = outOf(at);
    if (out === undefined) throw new Error("the run has no output folder");
    // Whether a file is at a path of the output folder, asked of the held folder level by level: a level that is no real folder holds
    // none, and an output folder that is no longer the one the run made is not asked at all.
    const outputFileVersion = (path: string): string | undefined => {
      const segments = path.split("/");
      try {
        return out.walk(segments.slice(0, -1))?.fileVersion(segments.at(-1) as string);
      } catch (error) {
        if (error instanceof OwnedFsError && error.reason === "not-plain") return undefined;
        throw error;
      }
    };
    const stageDir = (stageId: string): OwnedDir => {
      const id = file.stages[stageId]?.dir;
      const dir = id === undefined ? undefined : at.run.child(stageDirName(stageId), id);
      if (dir === undefined) throw new Error("a stage of the join has no folder");
      return dir;
    };
    const next = new Map(Object.entries(file.out));
    // Where the output folder's names fold case, two paths that differ by case alone are one file: the run folder's own entries tell.
    // Paths are composed and then folded to capitals, which joins what such file systems join: letters that differ by case, a letter
    // and its compatibility sign, a composed letter and its decomposed spelling. It is not the volume's own table, and it errs to the
    // safe side: a pair it joins that the volume keeps apart is contested for nothing, except a composed and a decomposed spelling
    // that one stage holds side by side.
    const folds = projectFoldsCase(at.run.path, options.nameReader) === true;
    const fold = (path: string): string => folds ? path.normalize("NFC").toUpperCase() : path;
    const spelled = new Map([...next.keys()].map(path => [fold(path), path]));
    const contested = new Map<string, Set<string>>();
    const copies: { stageId: string; path: string; sha256: string; size: number }[] = [];
    for (const stageId of stageIds) {
      const entry = file.stages[stageId] as StageEntry;
      const own = new Set((entry.manifest ?? []).map(item => item.path));
      for (const item of entry.manifest ?? []) {
        const folded = fold(item.path);
        const known = next.has(item.path) ? item.path : spelled.get(folded) ?? item.path;
        const held = next.get(known);
        if (held === undefined || (known === item.path && held.sha256 === item.sha256)) {
          if (held === undefined) { next.set(item.path, { sha256: item.sha256, size: item.size, stageId }); spelled.set(folded, item.path); copies.push({ stageId, ...item }); }
          continue;
        }
        if (known !== item.path) {
          // A composed and a decomposed spelling one stage holds side by side are two files: its volume keeps them apart. A pair that
          // differs by case stays contested: the output folder may fold what a folder of the stage does not.
          if (held.stageId === stageId && own.has(known) && item.path.normalize("NFC") === known.normalize("NFC")) {
            next.set(item.path, { sha256: item.sha256, size: item.size, stageId });
            copies.push({ stageId, ...item });
            continue;
          }
          // The same file under another spelling: two answers for one name, whatever each holds.
          contested.set(known, (contested.get(known) ?? new Set([held.stageId])).add(stageId));
          continue;
        }
        // A stage may replace exactly the content it was seeded with; any other difference is two answers for one path.
        if (!stageIds.includes(held.stageId) && entry.seeded?.[item.path] === held.sha256) {
          next.set(item.path, { sha256: item.sha256, size: item.size, stageId });
          copies.push({ stageId, ...item });
          continue;
        }
        const stages = contested.get(item.path) ?? new Set([held.stageId]);
        stages.add(stageId);
        contested.set(item.path, stages);
      }
    }
    const files: ConflictFile[] = [];
    for (const [path, stages] of [...contested].sort(([a], [b]) => a < b ? -1 : 1)) {
      // A file the user put at the contested path is the resolution: it stays, and no stage's copy replaces it.
      const onDisk = outputFileVersion(path) === undefined ? undefined : await hashSeedFile(out, path);
      const recorded = file.out[path]?.sha256;
      if (onDisk !== undefined && onDisk.sha256 !== recorded) next.set(path, { ...onDisk, stageId: [...stages].at(-1) as string });
      else files.push({ path, stageIds: [...stages] });
    }
    if (files.length > 0) return conflictOf(run, joinId, "same-path", files, Object.fromEntries(stageIds.map(id => [id, file.stages[id]?.manifest ?? []])));
    const wanted: { copy: (typeof copies)[number]; version: string | undefined }[] = [];
    const keepUserOutput = (copy: (typeof copies)[number], there: { sha256: string; size: number }): boolean => {
      if (there.sha256 === copy.sha256 || there.sha256 === file.out[copy.path]?.sha256) return false;
      next.set(copy.path, { ...there, stageId: copy.stageId });
      return true;
    };
    // Checked before anything is written: each sealed file is still what was sealed, and a file the host did not put in the output folder stays.
    for (const copy of copies) {
      if (contested.has(copy.path)) continue;
      if ((await hashSeedFile(stageDir(copy.stageId), copy.path)).sha256 !== copy.sha256) throw new Error("a sealed stage file changed before it was collected");
      const version = outputFileVersion(copy.path);
      const there = version === undefined ? undefined : await hashSeedFile(out, copy.path);
      if (there === undefined || !keepUserOutput(copy, there)) wanted.push({ copy, version });
    }
    const assertAuthority = () => authority?.throwIfAborted();
    assertAuthority();
    const staged = wanted.length > 0 ? at.run.makeTemp("collect-") : undefined;
    const published = new Map<string, WorkspaceRecord["out"][string]>();
    try {
      if (staged) {
        // Prepare the verified bytes off the output tree. An interrupted read leaves the previous output intact.
        const prepared = [];
        for (const { copy, version } of wanted) {
          assertAuthority();
          const [source] = await copySeedFiles(stageDir(copy.stageId), staged, [copy.path], new Map([[copy.path, copy.sha256]]), false, authority);
          if (source === undefined) throw new Error("a staged copy is missing");
          prepared.push({ copy, source, version });
        }
        // Publish without yielding. A failed rename leaves the last destination intact.
        const keptUserOutput = Symbol();
        for (const { copy, source, version } of prepared) {
          const segments = copy.path.split("/");
          const leaf = segments.pop() as string;
          assertAuthority();
          const destination = out.ensurePath(segments);
          try {
            destination.replaceFileFrom(leaf, source.directory, leaf, source.id, () => {
              assertAuthority();
              if (destination.fileVersion(leaf) === version) return;
              let there: ReturnType<OwnedDir["hashFile"]>;
              try { there = destination.hashFile(leaf); }
              catch (error) {
                if (!(error instanceof OwnedFsError) || error.reason !== "changed") throw error;
                // Preserve the edit without recording a digest for bytes we could not read consistently.
                next.delete(copy.path);
                throw keptUserOutput;
              }
              if (there !== undefined && keepUserOutput(copy, there)) throw keptUserOutput;
              assertAuthority();
            });
          } catch (error) {
            if (error === keptUserOutput) continue;
            throw error;
          }
          published.set(copy.path, { sha256: copy.sha256, size: copy.size, stageId: copy.stageId });
        }
      }
      assertAuthority();
      file.out = Object.fromEntries(next);
      file.joins[joinId] = true;
      writeRunFile(at, file);
    } catch (error) {
      // Keep the identity of each completed copy so a later attempt can distinguish it from a user's edit.
      delete file.joins[joinId];
      if (published.size > 0) {
        file.out = Object.fromEntries([...Object.entries(file.out), ...published]);
        writeRunFile(at, file);
      }
      throw error;
    } finally {
      if (staged) await at.run.remove(basename(staged.path), staged.id);
    }
    return { ok: true };
  }

  function integrate(run: RunRef, joinId: string, stageIds: readonly string[], authority?: AbortSignal): ReturnType<StageWorkspaceProvider["integrate"]> {
    return serial(run.runId, async () => {
      authority?.throwIfAborted();
      const found = locate(run);
      if (!found) throw new Error("the run has no workspace");
      return found.file.kind === "git" ? integrateGit(run, found, joinId, stageIds, authority) : integrateFolder(run, found, joinId, stageIds, authority);
    });
  }

  function openJoinFolder(run: RunRef, open: (path: string) => Promise<boolean>): Promise<boolean> {
    return serial(run.runId, async () => {
      try {
        const at = locate(run);
        if (!at?.live || at.file.kind !== "git" || at.file.joinDir === undefined) return false;
        const folder = at.run.child(JOIN_DIR, at.file.joinDir);
        if (!folder) return false;
        folder.check();
        return await open(folder.path);
      } catch {
        return false;
      }
    });
  }

  /** The exact direct ref at the expected commit. A similarly named child ref or a symbolic ref carries no ownership. */
  async function refStillAt(root: string, name: string, oid: string): Promise<boolean> {
    const args = ["for-each-ref", "--count=1", "--format=%(refname)%00%(objectname)%00%(symref)", END_OF_OPTIONS, name];
    const result = await git.run(root, args, { exact: true, requiresFloor: true });
    if (result.stderr !== "") throw new Error("the run branch could not be verified");
    return answered(args, result) === `${name}${NUL}${oid}${NUL}\n`;
  }

  /** Match the current ref's last reflog entry to the receipt written before creation. */
  async function hasCreationReceipt(root: string, name: string, oid: string, creation: string): Promise<boolean> {
    const args = ["reflog", "show", "--no-show-signature", "--no-notes", "--no-decorate", "--format=%H%x00%gs", "-1", END_OF_OPTIONS, name];
    const result = await git.run(root, args, { exact: true, requiresFloor: true });
    if (result.stderr !== "") throw new Error("the branch creation receipt could not be verified");
    return answered(args, result) === `${oid}${NUL}${creation}\n`;
  }

  /** Keep branches that moved, and keep the record when recovery cannot establish that an owned branch is gone. */
  async function deleteRunRefs(at: Held, recover: boolean, signal: AbortSignal): Promise<void> {
    const { file } = at;
    const root = at.live?.root;
    if (root === undefined) return;
    for (const ref of file.refs) {
      if (ref.creation !== undefined && !recover) continue;
      await assertRepository(at);
      const oid = ref.oid ?? file.baseCommit;
      if (oid === undefined) throw new Error("the run branch has no base commit");
      if (recover) {
        if (!await refStillAt(root, ref.name, oid)) continue;
        if (ref.creation !== undefined && !await hasCreationReceipt(root, ref.name, oid, ref.creation)) continue;
        await assertRepository(at);
      }
      signal.throwIfAborted();
      const deleted = await git.run(root, ["update-ref", "--no-deref", "-d", END_OF_OPTIONS, ref.name, oid], { requiresFloor: true, signal }).catch(() => undefined);
      signal.throwIfAborted();
      if (deleted?.code !== 0) {
        if (recover) {
          await assertRepository(at);
          if (await refStillAt(root, ref.name, oid)) throw new Error("the run branch could not be removed");
        }
        continue;
      }
      file.refs = file.refs.filter(entry => entry !== ref);
      writeRunFile(at, file);
    }
  }

  /** What of the run folder itself is no longer what its record names; nothing of the project or its repository is asked. */
  function hostMismatches(at: Held): Mismatch[] {
    const { file } = at;
    try { at.run.check(); } catch { return [{ field: "self", side: "host" }]; }
    if (readRunFile(at) === null) return [{ field: "record", side: "host" }];
    const found: Mismatch[] = [];
    const node = (field: string, name: string, id: NodeId | undefined): void => {
      try {
        if (id !== undefined) at.run.child(name, id);
        else if (at.run.entryId(name) !== undefined) throw new OwnedFsError("changed", "the folder is not recorded");
      } catch { found.push({ field, side: "host" }); }
    };
    for (const [stageId, entry] of Object.entries(file.stages)) {
      const name = stageDirName(stageId);
      try {
        if (entry.pendingRemoval !== undefined && hasRetiredFolder(entry.pendingRemoval.id, stagePin(at, stageId))) continue;
        if (at.run.entryId(name) === undefined) continue;
        const identity = stageOwnership(at, stageId, entry);
        if (identity !== undefined) {
          const stage = heldStage(at, stageId, identity, true);
          if (stage !== undefined && (file.kind !== "git" || file.registrations[stageId] !== undefined || stage.entryId(".git") === undefined)) continue;
        }
        const unpinned = unpinnedStageId(at, stageId, entry);
        if (unpinned !== undefined && at.run.child(name, unpinned) !== undefined) continue;
      } catch { /* the workspace stays when any stage could not be verified */ }
      found.push({ field: `stages.${stageId}.dir`, side: "host" });
    }
    if (file.kind === "git") node("joinDir", JOIN_DIR, file.joinDir);
    if (file.kind === "folder") node("outDir", OUT_DIR, file.outDir);
    return found;
  }

  /** What of the run is no longer what its record names, read before a removal starts. */
  async function preflight(at: Held): Promise<Mismatch[]> {
    const { file } = at;
    const found = hostMismatches(at);
    if (found.length > 0) return found;
    // With the repository not the one the record names, or not checked, nothing is asked about its registrations.
    let mismatch: Mismatch | undefined;
    try { mismatch = await repositoryMismatch(at); } catch { return [{ field: "self", side: "host" }]; }
    if (mismatch !== undefined) return [mismatch];
    for (const [key, registration] of Object.entries(file.registrations)) {
      // Only an identity found to differ proves the registration another's; evidence that could not be read may still be the run's own.
      try { ownRegistration(at, key, registration); } catch (error) {
        found.push({ field: `registrations.${key}`, side: error instanceof OwnedFsError && error.reason === "changed" ? "repo" : "unverified" });
      }
    }
    return found;
  }

  /**
   * Stage folders, and for "all" the integration worktree and the record; the run branch stays, and so does the output folder with its
   * record unless `output` is "drop". "all" starts only when every folder of the run is still the directory its record names; else the
   * whole run stays as it is. It stays as well, record and registrations included, when a path of the record could not be checked
   * against an open project: nothing is asked of such a path, and what the run left in the repository is not lost with its record.
   * When it is the open project or its repository that is no longer what the record names, the run folder still goes, and nothing in
   * the repository is touched: its branch and worktree list stay as they are. What left the whole run as it is, or undefined.
   */
  async function releaseIn(at: Held, stageIds: readonly string[] | "all", output: "keep" | "drop" = "keep", recover = false): Promise<Mismatch[] | undefined> {
    const { file } = at;
    const { signal } = removalAbort;
    signal.throwIfAborted();
    if (stageIds !== "all") {
      for (const stageId of stageIds) if (file.stages[stageId] !== undefined) await removeStage(at, stageId);
      return undefined;
    }
    // A superseded receipt carries no cleanup authority. Leave its targets and record for inspection.
    if (file.wholeRemoval !== undefined) {
      const left: Mismatch[] = [{ field: "removal targets", side: "unverified" }];
      reportLeft(at, left);
      return left;
    }
    const mismatches = await preflight(at);
    signal.throwIfAborted();
    if (reportLeft(at, mismatches)) return mismatches;
    const repo = fields(mismatches, "repo") === "";
    if (!repo && firstReport(at, "repo", fields(mismatches, "repo"))) log.warn("a run's repository is left as it is: %s is not what its record names (run=%s)", fields(mismatches, "repo"), file.runId);
    const folderName = file.kind === "git" ? JOIN_DIR : OUT_DIR;
    const id = file.kind === "git" ? file.joinDir : file.outDir;
    const dropsFolder = file.kind === "git" || output === "drop";
    const verifyFolder = (): boolean => {
      if (at.run.entryId(folderName) === undefined) return true;
      const folder = id === undefined ? undefined : at.run.child(folderName, id);
      // A record from before creation receipts holds its folder by the persisted directory ID alone, as on main.
      return folder !== undefined && (file.removalEvidence !== true || hasCreationRecord(at, folderName, folder));
    };
    if (dropsFolder && !verifyFolder()) {
      const left: Mismatch[] = [{ field: folderName, side: "unverified" }];
      reportLeft(at, left);
      return left;
    }
    const removeFolder = async (): Promise<void> => {
      if (!verifyFolder()) throw new OwnedFsError("changed", "the folder has no creation ownership record");
      await at.run.remove(folderName, id, "verify-reparse", signal);
      if (at.run.entryId(folderName) !== undefined) throw new OwnedFsError("changed", "a replacement run folder entry was left in place");
    };
    // As on main, a busy stage stops the release; only that stage's recorded removal is retried later.
    for (const stageId of Object.keys(file.stages)) await removeStage(at, stageId, repo);
    await clearIgnoreFolders(at, signal);
    if (file.kind === "git") {
      if (repo && file.joinDir !== undefined && at.run.child(JOIN_DIR, file.joinDir)?.entryId(".git") !== undefined && file.registrations[JOIN_DIR] === undefined) {
        return [{ field: "registrations._join", side: "unverified" }];
      }
      await removeFolder();
      if (file.joinDir !== undefined) {
        delete file.joinDir;
        writeRunFile(at, file);
      }
      if (repo) {
        await removeRegistration(at, JOIN_DIR, signal);
        await deleteRunRefs(at, recover, signal);
      }
    }
    if (file.kind === "folder") {
      if (output === "keep" && at.run.entryId(OUT_DIR) !== undefined) return undefined;
      await removeFolder();
    }
    await dropRepositoryPins(at, signal);
    await finishRunFolder(at, signal);
    return undefined;
  }

  const finalRecord = (root: string): string => `${basename(root)}.final.json`;

  /** The sibling record survives retirement and authorizes only an empty-directory finalization. */
  async function finishRunFolder(at: Held, signal: AbortSignal): Promise<void> {
    const pin = runPin(at);
    const slug = basename(at.runRoot);
    const receipt = finalRecord(at.runRoot);
    await clearReceipt(at, `${RUN_FILE}.tmp`, signal);
    await clearCompletedReceipts(at, signal);
    if (at.run.list().some(name => name !== RUN_MARK && name !== RUN_FILE)) {
      throw new OwnedFsError("changed", "unverified entries were left in the run workspace");
    }
    for (const name of at.project.list()) {
      if (name !== pin.name && name.endsWith(".pin")) await dropPin(at.project, name, name.startsWith(`${slug}.`) ? "any" : undefined, signal);
    }
    for (const name of [JOIN_DIR, OUT_DIR]) await clearCreationRecord(at, name, signal);
    at.project.writeFileAtomic(receipt, JSON.stringify(at.file));
    await at.project.remove(slug, at.file.self, "verify-reparse", signal, { ...pin, preserve: RUN_FILE, emptyOnly: true });
    await finishRetiredRun(at, signal);
  }

  async function finishRetiredRun(at: Pick<Held, "runRoot" | "project" | "file">, signal: AbortSignal): Promise<void> {
    const pin = runPin(at);
    const slug = basename(at.runRoot);
    if (hasRetiredFolder(at.file.self, pin)) {
      await at.project.remove(slug, at.file.self, "verify-reparse", signal, { ...pin, preserve: RUN_FILE, emptyOnly: true });
    }
    if (at.project.entryId(slug) !== undefined) throw new OwnedFsError("changed", "the run folder still exists");
    for (const name of at.project.list()) if (name.startsWith(`${slug}.`) && name.endsWith(".pin")) await dropPin(at.project, name, "any", signal);
    // No repository is touched by finalization. Repository pins are handled by the caller with live context.
    const receipt = finalRecord(at.runRoot);
    const receiptId = at.project.entryId(receipt, "single-link-file");
    if (receiptId !== undefined) await at.project.remove(receipt, receiptId, "verify-reparse", signal);
    signal.throwIfAborted();
    try { at.project.removeSelfIfEmpty(); } catch { /* the shared project folder can stay */ }
  }

  const fields = (mismatches: readonly Mismatch[], side: Mismatch["side"]): string => mismatches.filter(entry => entry.side === side).map(entry => entry.field).join(", ");
  /** Said once for a record: a folder that stays is found again at every boot, and a record that takes its place is another. */
  function firstReport(at: Held, side: Mismatch["side"], said: string): boolean {
    const key = `${side}\n${ownerOf(at.file)}\n${said}`;
    return !warnedOnce.has(key) && warnedOnce.add(key).has(key);
  }

  /** Tells what leaves the whole run as it is; true when something does. */
  function reportLeft(at: Held, mismatches: readonly Mismatch[]): boolean {
    for (const side of ["host", "unverified"] as const) {
      const said = fields(mismatches, side);
      if (said === "") continue;
      if (firstReport(at, side, said)) log.warn(side === "host" ? "a run's workspace stays as it is: %s is not what its record names (run=%s)" : "a run's cleanup is unverified and everything of it is left: %s is not the open project's (run=%s)", said, at.file.runId);
      return true;
    }
    return false;
  }

  function release(run: RunRef, stageIds: readonly string[] | "all", isCurrent?: () => boolean): Promise<void> {
    return serial(run.runId, async () => {
      if (disposed || isCurrent?.() === false) return;
      const found = locate(run);
      if (!found) return;
      await releaseIn(found, stageIds, "keep", run.provisional === true);
      if (stageIds === "all") roots.delete(runSlug(run.itemId, run.runId));
    });
  }

  const unreadable = new Set<string>();

  type FinalizingRun = Pick<Held, "runRoot" | "project" | "file">;
  function readFinalRecord(project: OwnedDir, name: string): FinalizingRun | undefined {
    const slug = /^([a-f0-9]{12})\.final\.json$/u.exec(name)?.[1];
    if (slug === undefined) return undefined;
    const raw = exactText(project.readFile(name));
    if (raw === undefined) return undefined;
    const file: unknown = JSON.parse(raw);
    const runRoot = join(project.path, slug);
    if (!isWorkspaceRecord(file) || !recordFits(aveHome(), {
      path: runRoot, id: file.self.split("+")[0] as NodeId, self: file.self,
    }, { ...file, registrations: {} })) return undefined;
    return { runRoot, project, file };
  }

  /** Every run folder that holds its own record. A folder without one was not made by a run the host can name; it is left alone.
   * `whole`: every level under `worktrees` was listed, but for the files found where a folder would be: a file holds no run. `unread`: the names of the run folders that hold no record the host reads, in
   * lower case as a run's own name is, since a volume that folds case finds a run's folder under any spelling of it; a run that is
   * not among `runs` has no folder when its name is not among these either. */
  function recordedRuns(warnUnreadable = true): { runs: Held[]; finalizing: FinalizingRun[]; whole: boolean; unread: Set<string> } {
    const found: Held[] = [];
    const finalizing: FinalizingRun[] = [];
    const unread = new Set<string>();
    let whole = true;
    try {
      const base = holdDir(aveHome()).existing(WORKTREES_DIR);
      if (base === undefined) return { runs: found, finalizing, whole, unread };
      for (const name of base.list()) {
        try {
          // A file where a project's folder would be holds no run.
          if (base.isFile(name)) continue;
          const project = base.existing(name);
          // Gone since it was listed: what it held is not known.
          if (project === undefined) { whole = false; continue; }
          for (const slug of project.list()) {
            const retired = /^([a-f0-9]{12})\.pin\.retired$/iu.exec(slug)?.[1];
            if (retired !== undefined) { unread.add(retired.toLowerCase()); continue; }
            if (/^[a-f0-9]{12}\.final\.json$/iu.test(slug)) {
              unread.add(slug.slice(0, 12).toLowerCase());
              try {
                const final = readFinalRecord(project, slug);
                if (final !== undefined && project.entryId(basename(final.runRoot)) === undefined) finalizing.push(final);
              } catch { /* a receipt that could not be verified keeps its recovery row */ }
              continue;
            }
            let run: OwnedDir | undefined;
            try {
              // So does a file where a run's folder would be.
              if (project.isFile(slug)) continue;
              run = project.existing(slug);
            } catch (error) {
              // The project's folder is no longer the one that was listed: what that one holds is not known. Any other entry that
              // is no real directory, or cannot be read, may be the run's whose name it carries.
              if (error instanceof OwnedFsError && error.reason === "moved") whole = false;
            }
            if (run === undefined) { unread.add(slug.toLowerCase()); continue; }
            const runRoot = join(worktreesRoot(), name, slug);
            const file = readRunFile({ runRoot, project, run });
            if (file !== null) { found.push({ runRoot, file, project, run }); continue; }
            unread.add(slug.toLowerCase());
            if (warnUnreadable && !unreadable.has(runRoot)) {
              unreadable.add(runRoot);
              log.warn("a folder under worktrees holds no record of its own and is left as it is: %s/%s", name, slug);
            }
          }
        } catch {
          // An entry that could not be read, or one read under a `worktrees` that is no longer the one listed, may hold any run's;
          // the projects after it are read all the same.
          whole = false;
        }
      }
    } catch {
      // A `worktrees` that is no real directory, or cannot be listed, may hold any run's folder.
      whole = false;
    }
    return { runs: found, finalizing, whole, unread };
  }

  /** Inside the run's queue, a run folder seen earlier: the same directories holding the same owner's record, as it reads now. Null for
   * any other, which is then left as it is. */
  function heldStill(seen: Held): Held | null {
    try { seen.run.check(); } catch { return null; }
    const file = readRunFile(seen);
    return file !== null && ownerOf(file) === ownerOf(seen.file) ? { ...seen, file } : null;
  }

  /** Whether the stores let the run's output go, read now. A start publishes its folder before it stores its record, so only a read
   * begun after the folder was listed, with the run's queue held, decides: by then the run's row is on the board. */
  /** The run folders a discard left whole on the root it was given for them, only for what the project or its repository answered, each
   * with the owner of the record it held and that root. While the same record is held, a discard given no root anew does not judge the
   * project again: with none it would report as a second fault what is the first one still. The run folder itself is still checked. */
  const leftWhole = new Map<string, { owner: string; root: RemovedRunProject | undefined }>();
  /** Takes the whole run apart, and remembers the one that was left whole. */
  async function dropWhole(current: Held, root: RemovedRunProject | undefined, live: string | undefined, output: "keep" | "drop", recover = false): Promise<void> {
    leftWhole.delete(current.runRoot);
    const at = { ...current, ...liveOf(current.file, live) };
    if (at.live !== undefined) schedulePendingRemovals(at);
    const left = await releaseIn(at, "all", output, recover);
    if (root !== undefined && left?.every(entry => entry.side === "unverified") === true) leftWhole.set(current.runRoot, { owner: ownerOf(current.file), root });
  }

  async function removableNow(run: { runId: string; itemId: number }): Promise<boolean> {
    return (await options.removable?.())?.(run) === true;
  }

  async function discard(projects: ReadonlyMap<string, RemovedRunProject>, waits?: (runId: string) => boolean): Promise<readonly string[]> {
    const taken: string[] = [];
    // A first selection only, so that the stores are read again for the few runs it names and not for every folder.
    const selected = await options.removable?.();
    if (selected === undefined) return taken;
    const listed = recordedRuns();
    // A run folder no longer listed holds no record the memo could still be of.
    if (listed.whole) for (const runRoot of leftWhole.keys()) if (!listed.runs.some(seen => seen.runRoot === runRoot)) leftWhole.delete(runRoot);
    for (const seen of listed.runs) {
      const { runId, itemId } = seen.file;
      if (!selected({ runId, itemId })) continue;
      let waiting = false;
      await serial(runId, async () => {
        if (!(await removableNow({ runId, itemId }))) return;
        // Asked after the last wait: what `projects` holds was read before the stores were, and the run's root may have come since.
        waiting = waits?.(runId) === true;
        if (waiting) return;
        const current = heldStill(seen);
        if (current === null) { leftWhole.delete(seen.runRoot); return; }
        const root = projects.get(runId);
        const left = leftWhole.get(seen.runRoot);
        if (left !== undefined && left.owner === ownerOf(current.file) && (root === undefined || root === left.root)) {
          // Given the very root it was judged on, that root is used up all the same.
          if (root !== undefined) taken.push(runId);
          reportLeft(current, hostMismatches(current));
          return;
        }
        taken.push(runId);
        await dropWhole(current, root, root?.projectRoot, "drop");
      });
      if (!waiting) roots.delete(runSlug(itemId, runId));
    }
    // A run with no folder left has nothing a root could be used for. A folder that could not be read may be the run's whose name
    // it carries, under whichever project; a level that could not be listed may hold any run's.
    if (listed.whole) {
      const recorded = new Set(listed.runs.map(seen => seen.file.runId));
      for (const [runId, { itemId }] of projects) if (!recorded.has(runId) && !listed.unread.has(runSlug(itemId, runId))) taken.push(runId);
    }
    return taken;
  }

  const sweep: StageWorkspaceProvider["sweep"] = async (activeRunIds, projects, recovery) => {
    const active = new Set(activeRunIds);
    // What a stop between a record's removal and the discard left behind goes here; an answer that could not be had keeps it.
    const selected = await options.removable?.().catch(() => undefined);
    const listed = recordedRuns();
    for (const final of listed.finalizing) {
      if (active.has(final.file.runId)) continue;
      await serial(final.file.runId, () => finishRetiredRun(final, removalAbort.signal)).catch((error: unknown) => {
        log.warn("run workspace finalization could not finish (run=%s): %s", final.file.runId, (error as Error).message);
      });
    }
    for (const seen of listed.runs) {
      const { runId, itemId } = seen.file;
      const live = liveOf(seen.file, projects?.get(runId));
      if (live.live !== undefined) schedulePendingRemovals({ ...seen, ...live });
      if (active.has(runId)) {
        // A run that goes on keeps its stages and its output; what a stop during a seeding left of the ignore matcher still goes.
        await serial(runId, async () => {
          const current = heldStill(seen);
          if (current !== null) await clearIgnoreFolders(current, removalAbort.signal);
        }).catch((error: unknown) => log.warn("an ignore matcher's folder was not removed: %s", (error as Error).message));
        continue;
      }
      const pending = recovery?.projects.get(runId);
      const requested = pending?.itemId === itemId ? pending : undefined;
      await serial(runId, async () => {
        const output = requested !== undefined || (selected?.({ runId, itemId }) === true && await removableNow({ runId, itemId }).catch(() => false)) ? "drop" : "keep";
        const current = heldStill(seen);
        if (current !== null) await dropWhole(current, undefined, requested?.projectRoot ?? projects?.get(runId), output, requested !== undefined);
      }).catch((error: unknown) => {
        if (requested !== undefined) log.warn("provisional workspace cleanup could not finish (run=%s): %s", runId, (error as Error).message);
      });
      roots.delete(runSlug(itemId, runId));
    }
    if (recovery === undefined || recovery.projects.size === 0) return;
    const remaining = recordedRuns();
    if (!remaining.whole) return;
    const recorded = new Set(remaining.runs.map(seen => seen.file.runId));
    for (const [runId, { itemId }] of recovery.projects) {
      if (!active.has(runId) && !recorded.has(runId) && !remaining.unread.has(runSlug(itemId, runId))) recovery.onVerified(runId);
    }
  };

  const startupHome = aveHome();
  const startup = setTimeout(() => {
    if (aveHome() !== startupHome) return;
    for (const seen of recordedRuns(false).runs) schedulePendingRemovals(seen);
  }, 0);
  startup.unref();
  return {
    open, prepare, seal, integrate, openJoinFolder, release, discard, sweep,
    dispose() {
      disposed = true;
      removalAbort.abort();
      clearTimeout(startup);
      removals.dispose();
    },
  };
}
