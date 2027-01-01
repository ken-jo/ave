import { createHash } from "node:crypto";
import { accessSync, appendFileSync, closeSync, constants, createReadStream, createWriteStream, existsSync, fchmodSync, lstatSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { readStableRegularFileUtf8 } from "../../lib/stable-regular-file.js";
import { hasControlChars } from "../../shared/display-safe-text.js";
import { COMMIT_ID, type HostGit, HostGitError, pushHost, readRemoteUrl, REMOTE_NAME, remoteGitCall, SIGN_IN_FAILURE, withoutUrlSecrets } from "./host-git.js";
import { holdDir, OwnedFsError } from "./owned-fs.js";

/** One part of a line of git work that only the host can do: it needs the person's sign-in, or the repository's settings. */
export type UnattendedGitStep =
  | { kind: "push"; remote?: string; refs: readonly string[]; flags: readonly string[]; upstream: boolean; dryRun: boolean; skipsHook: boolean }
  /** `merge`: the options of a `git pull`, whose merge runs isolated after this fetch. */
  | { kind: "fetch"; remote?: string; refs: readonly string[]; flags: readonly string[]; all: boolean; merge?: readonly string[] }
  | { kind: "author"; key: "user.name" | "user.email"; value: string };

/** What a repository's pre-push hook is given. `folder`: the hooks folder, when the isolated git would not find it by itself. `list`: the file with what the push updates, in a private folder. */
export interface PrePushHook { folder?: string; remote: string; url: string; list: string }

/** `started`: false when the isolation or Ave refused the command, so that nothing of it ran. */
interface Ran { ok: boolean; output: string; started: boolean }
export interface UnattendedGitHost {
  git: HostGit;
  cwd: string;
  /** An empty folder that isolated commands can neither write nor read. */
  privateFolder: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** When the conversation's run began; an address set later is not the repository's own. */
  runBegan: number | undefined;
  /** What the person's saved rules say about a connection to the host. */
  addressRule(host: string): Promise<"allow" | "refuse" | undefined>;
  /** Called each time just before Ave's own git starts to contact the remote, so a start that fails or is cut off counts too. */
  contacts(): void;
  /** Whether an isolated command of this conversation may have written the file. */
  isolatedCanWrite(path: string): boolean;
  /** Runs the hook in the isolation. That command alone may read the folder of `list`. */
  runPrePush(hook: PrePushHook): Promise<Ran>;
  /** Runs git commands as one isolated command in the repository, the next only after the one before succeeded. It alone may read `folder`. */
  runIsolatedGit(commands: readonly (readonly string[])[], folder?: string): Promise<Ran>;
}

/** `merge`: the git command that brings what a pull fetched into the branch. */
export interface UnattendedGitResult { ok: boolean; output: string; merge?: readonly string[] }

class Refusal extends Error {}
const refuse = (reason: string): never => { throw new Refusal(reason); };

// Settings of the repository through which git would start a program, load other settings, sign in otherwise or connect to another place.
const DECIDES_FOR_GIT = /^(?:include|includeif|credential|http|url|protocol|ssh)\.|^core\.(?:sshcommand|gitproxy|askpass|alternaterefscommand)$|^remote\..*\.(?:vcs|proxy|proxyauthmethod|uploadpack|receivepack)$|^(?:fetch|transfer)\.bundleuri$/su;
const REF_OPERAND = /^(?![-+:])[^\s:]+(?::(?!-)[^\s:]+)?$/u;
// Only phrases git itself writes are shown: a sign-in program can write its secrets to the same output.
const KNOWN_FAILURE = new RegExp(`${SIGN_IN_FAILURE.source}|could not resolve host|repository not found|has no upstream branch|does not match any|couldn't find remote ref|refusing to fetch into|(?:connection|operation) timed out|unable to access|not currently on a branch|cannot lock ref`, "iu");

interface Setting { own: boolean; origin: string; key: string; value: string }
interface Repository { common: string; control: string; top: string; settings: Setting[]; hooks: { folder: string; own: boolean }; newAddress: string | undefined }
/** A repository of Ave's own. `refs`: its refs before the remote was reached. */
interface Mirror { folder: string; remote: string; url: string; refs: readonly string[]; format: string }

// Settings files Ave wrote a name into, by what they were afterwards: that write is no change of an address.
const writtenByAve = new Map<string, string>();

/**
 * Runs one step. Git with the sign-in only reads the project's repository and works in a private one that no isolated command can write. What the
 * project gets from there an isolated git fetches, so a link planted in `.git` leads no further than that command could write anyway. Nothing git or a
 * sign-in program wrote is passed on but git's own result lines and known phrases.
 */
export async function runUnattendedGitStep(host: UnattendedGitHost, step: UnattendedGitStep): Promise<UnattendedGitResult> {
  const run = async (args: readonly string[], cwd = host.cwd, stdin?: string) =>
    host.git.run(cwd, args, { ...remoteGitCall(host.timeoutMs), ...(stdin === undefined ? {} : { stdin }), ...(host.signal ? { signal: host.signal } : {}) });
  /** The one place where git starts that contacts the remote. */
  const reach = (args: readonly string[], cwd: string) => { host.contacts(); return run(args, cwd); };
  const read = async (args: readonly string[], otherwise: string, cwd = host.cwd, stdin?: string): Promise<string> => {
    const { code, stdout } = await run(args, cwd, stdin);
    return code === 0 ? stdout.replace(/\n$/u, "") : refuse(otherwise);
  };

  async function readSettings(folder = host.cwd): Promise<Setting[]> {
    const fields = (await read(["config", "--null", "--show-scope", "--show-origin", "--includes", "--list"], "The settings of the repository could not be read.", folder)).split("\0");
    const settings: Setting[] = [];
    for (let at = 0; at + 2 < fields.length; at += 3) {
      const [scope = "", origin = "", entry = ""] = fields.slice(at, at + 3);
      const [key = "", ...value] = entry.split("\n");
      if (scope !== "command") settings.push({ own: scope !== "system" && scope !== "global", origin, key, value: value.join("\n") });
    }
    return settings;
  }

  /** Nothing an isolated command could have written may choose a program, other settings, another address or other objects for git here. */
  async function inspect(): Promise<Repository> {
    const [top = "", common = "", control = ""] = (await read(["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--absolute-git-dir"], "No repository was found in this folder.")).split("\n");
    const settings = await readSettings();
    for (const { own, origin, key } of settings) {
      if (own && DECIDES_FOR_GIT.test(key)) refuse(`The repository's own settings hold ${shownKey(key)}, which Ave does not follow outside the isolation.`);
      if (!own && origin.startsWith("file:") && host.isolatedCanWrite(resolve(host.cwd, origin.slice(5)))) refuse("A git settings file of the user lies in a folder that isolated commands can write.");
    }
    const objects = join(common, "objects");
    const linked = (folder: string): boolean => lstatSync(folder).isSymbolicLink() || readdirSync(folder, { withFileTypes: true }).some(entry => entry.isSymbolicLink());
    if (/[\n"]/u.test(objects) || existsSync(join(objects, "info", "alternates")) || [objects, join(objects, "pack")].some(folder => existsSync(folder) && linked(folder))) {
      refuse("The repository takes objects from another place.");
    }
    // The address is the repository's own only where no isolated command can write the settings it stands in, whenever they were written.
    const perTree = settings.some(({ own, origin }) => own && origin.endsWith("config.worktree"));
    const open = [join(common, "config"), ...perTree ? [join(control, "config.worktree")] : []].some(path => host.isolatedCanWrite(path));
    // An address from this conversation is a new connection too, as in a repository it has just made: the settings are asked, and for a linked working tree
    // the files that lead to them.
    const since = host.runBegan;
    const stood = (path: string): boolean => {
      const file = lstatSync(path, { throwIfNoEntry: false });
      return file === undefined || file.isDirectory() || since !== undefined && file.isFile() && (file.ctimeMs < since || writtenByAve.get(path) === versionAt(path));
    };
    const written = ![join(common, "config"), join(control, "config.worktree"), join(control, "commondir"), join(top, ".git")].every(stood);
    const newAddress = open ? "The settings of this repository lie where isolated commands can write"
      : !written ? undefined
        : since === 0 ? "Ave no longer knows when this conversation began" : "The settings of this repository were written during this conversation";
    return { top, common, control, settings, hooks: await hooksFolder(top, common), newAddress };
  }

  async function hooksFolder(top: string, common: string): Promise<Repository["hooks"]> {
    const { code, stdout } = await run(["config", "--null", "--show-scope", "--type=path", "--get-all", "core.hooksPath"]);
    const fields = code === 0 ? stdout.split("\0") : refuse("The hooks folder of the repository could not be read.");
    let found = { folder: join(common, "hooks"), own: true };
    for (let at = 0; at + 1 < fields.length; at += 2) {
      const [scope, folder = ""] = fields.slice(at, at + 2);
      // Git runs hooks from the top of the working tree. The command's own entry is the host's switch.
      if (scope !== "command") found = { folder: isAbsolute(folder) ? folder : resolve(top, folder), own: scope === "local" || scope === "worktree" };
    }
    return found;
  }

  function hasHook({ settings, hooks }: Repository, event: string): boolean {
    if (settings.some(({ key, value }) => /^hook\..*\.event$/su.test(key) && value === event)) refuse(`A ${event} hook is set in the git settings, which Ave cannot run here.`);
    const file = join(hooks.folder, event);
    if (!existsSync(file) && !existsSync(`${file}.exe`)) return false;
    // As git does, a file that is not executable is no hook.
    try { accessSync(existsSync(file) ? file : `${file}.exe`, constants.X_OK); return true; } catch { return false; }
  }

  const branch = async (): Promise<string | undefined> => {
    const { code, stdout } = await run(["symbolic-ref", "--short", "-q", "HEAD"]);
    return code === 0 ? stdout.trim() : undefined;
  };

  const remoteNames = ({ settings }: Repository): string[] => [...new Set(settings.flatMap(({ key }) => /^remote\.(.+)\.url$/su.exec(key)?.[1] ?? []))];

  /** The remote by its name in the settings, as git chooses it. */
  async function remoteOf(repository: Repository, named: string | undefined, use: "push" | "fetch"): Promise<string> {
    const remotes = remoteNames(repository);
    const current = named === undefined ? await branch() : undefined;
    const last = (key: string): string | undefined => repository.settings.filter(entry => entry.key === key).at(-1)?.value;
    const remote = named ?? (use === "push" ? last(`branch.${current}.pushremote`) ?? last("remote.pushdefault") : undefined)
      ?? last(`branch.${current}.remote`) ?? (remotes.length === 1 ? remotes[0] : undefined) ?? "origin";
    if (!REMOTE_NAME.test(remote) || !remotes.includes(remote)) refuse("Ave reaches only a remote that the repository's settings name.");
    return remote;
  }

  /** A repository of Ave's own with this one remote, the refs as they are now and the project's objects to read. */
  async function mirror({ common, settings, newAddress }: Repository, remote: string, use: "push" | "fetch"): Promise<Mirror> {
    const unread = "The refs of the repository could not be read.";
    const folder = mkdtempSync(join(host.privateFolder, "git-")), control = join(folder, ".git");
    const format = await read(["rev-parse", "--show-object-format"], unread);
    await read(["init", "-q", "--template=", `--object-format=${format}`], "Ave could not prepare its own repository.", folder);
    const current = await branch();
    const wanted = new Set([...["url", "pushurl", "fetch", "push", "tagopt", "mirror"].map(name => `remote.${remote}.${name}`),
      ...["remote", "merge", "pushremote"].map(name => `branch.${current}.${name}`), "push.default", "remote.pushdefault"]);
    const entries = settings.filter(({ own, key }) => own && wanted.has(key));
    writeFileSync(join(control, "config"), [readFileSync(join(control, "config"), "utf8"), // A commit graph or an index over the packs says again what the objects say, and an isolated command could have written it.
      "[core]\n\tlogAllRefUpdates = false\n\tcommitGraph = false\n\tmultiPackIndex = false\n[pack]\n\tuseBitmaps = false\n\tpackSizeLimit = 0", ...entries.map(configLine), configLine({ key: `remote.${remote}.followremotehead`, value: "never" })].join("\n"));
    writeFileSync(join(control, "objects", "info", "alternates"), `${join(common, "objects")}\n`);
    const shallow = holdDir(common).readFile("shallow")?.toString("latin1").split("\n").filter(id => COMMIT_ID.test(id)) ?? [];
    if (shallow.length > 0) writeFileSync(join(control, "shallow"), `${shallow.join("\n")}\n`);
    const refs = (await read(["for-each-ref", "--format=%(objectname) %(refname) %(symref)"], unread)).split("\n").flatMap(line => {
      const [id = "", name = "", symbolic] = line.split(" ");
      return symbolic || !COMMIT_ID.test(id) ? [] : [`create ${name} ${id}\n`];
    });
    await read(["update-ref", "--stdin"], unread, folder, refs.join(""));
    const head = current === undefined ? await read(["rev-parse", "--verify", "--quiet", "HEAD"], unread) : "";
    await read(current === undefined ? ["update-ref", "--no-deref", "HEAD", head] : ["symbolic-ref", "HEAD", `refs/heads/${current}`], unread, folder);
    // Settings the person keeps for some folders only (`includeIf "gitdir:"`) do not reach the private repository. Those for a branch do, now that HEAD is set.
    const persons = (from: readonly Setting[]): Setting[] => from.filter(({ own, key }) => !own && DECIDES_FOR_GIT.test(key) && !/^include/u.test(key));
    const here = persons(settings), there = persons(await readSettings(folder));
    const missed = here.find(({ key, value }, at) => there[at]?.key !== key || there[at].value !== value) ?? there[here.length];
    if (missed) refuse(`The user's git settings give ${shownKey(missed.key)} for this folder only. Ave cannot follow that when nobody is there.`);
    const found = await readRemoteUrl(host.git, folder, remote, remoteGitCall(host.timeoutMs), use);
    if (!("url" in found)) return refuse("The remote has no single https or ssh address.");
    const place = pushHost(found.url), rule = await host.addressRule(place);
    if (rule === "refuse") refuse("The user's rules do not allow a connection to this address.");
    if (newAddress !== undefined && rule !== "allow") {
      refuse(`${newAddress}, so its address is a new connection, and nobody is there to allow it. A saved allow rule for the host allows it: WebFetch(domain:${place.toLowerCase()})`);
    }
    return { folder, remote, url: withoutUrlSecrets(found.url), refs: await refsIn(folder), format };
  }

  /** `links`: also the refs that only name another one. */
  const refsIn = async (folder: string, links = false): Promise<string[]> =>
    (await read(["for-each-ref", "--format=%(objectname) %(refname) %(symref)"], "The refs could not be read.", folder)).split("\n")
      .filter(line => links || line.endsWith(" ")).map(line => line.split(" ", 2).join(" "));

  /** The branches that are checked out somewhere or that a rebase or a bisect has in hand. Git fetches into none of them, and update-ref does not ask. */
  async function branchesInUse({ common }: Repository): Promise<Set<string>> {
    const unread = "The working trees of the repository could not be read.";
    const names = (await read(["worktree", "list", "--porcelain"], unread)).split("\n").filter(line => line.startsWith("branch ")).map(line => line.slice(7));
    const trees = join(common, "worktrees");
    try {
      for (const folder of [common, ...existsSync(trees) ? readdirSync(trees).map(name => join(trees, name)) : []]) {
        for (const file of ["rebase-merge/head-name", "rebase-merge/update-refs", "rebase-apply/head-name", "BISECT_START"]) {
          const lines = readStableRegularFileUtf8(join(folder, file), 1_000_000, file)?.trim().split("\n") ?? [];
          names.push(...file === "BISECT_START" ? lines.map(line => `refs/heads/${line}`) : lines);
        }
      }
    } catch { refuse(unread); }
    return new Set(names);
  }

  interface Move { name: string; id: string | undefined; old: string | undefined }

  /** The one place that moves refs of the project: each only from the value it had, so that what came meanwhile stays. `first` goes before them. */
  async function moveRefs(why: string, moves: readonly Move[], folder?: string, first: readonly (readonly string[])[] = []): Promise<Ran> {
    const done = await inParts([...first, ...moves.map(({ name, id, old }) => id === undefined ? ["update-ref", "-d", name, old ?? ""] : ["update-ref", "-m", why, name, id, old ?? "0".repeat(id.length)])], folder);
    return done.ok ? done : { ...done, output: `${done.output.trimEnd()}\n${await whatMoved(moves)}`.trimStart() };
  }

  /** After a failure the project itself says which of its refs moved. */
  async function whatMoved(moves: readonly Move[]): Promise<string> {
    const there = valuesOf(await refsIn(host.cwd, true)), names = (moved: boolean): string => moves.filter(({ name, id }) => (there.get(name) === id) === moved).map(({ name }) => name).join(", ");
    return [["Moved", names(true)], ["Not moved", names(false)]].flatMap(([what, list]) => list === "" ? [] : [`${what}: ${list}`]).join("\n");
  }

  /**
   * An isolated git brings into the project what changed in the private repository, and `heads` as what was fetched. It reads a bundle file: from a folder
   * git would start its other half through sh, which does not run in the isolation on Windows. Ave writes the head of that file itself, because
   * `git bundle` leaves out a ref whose commit the project already has, as after every push. Each ref is named by itself, so nothing else in the project
   * moves. A fetch removes no ref, whatever the settings say about pruning. `left`: refs that changed in the project meanwhile; they stay as they are.
   */
  async function handOver(repository: Repository, { folder, refs, format }: Mirror, heads: readonly string[] = []): Promise<Ran & { left: readonly string[] }> {
    const unread = "What was fetched could not be read.";
    const before = valuesOf(refs), now = valuesOf(await refsIn(folder));
    const changed = [...now].filter(([name, id]) => before.get(name) !== id);
    if (changed.length === 0 && heads.length === 0) return { ok: true, output: "", started: false, left: [] };
    const own = mkdtempSync(join(host.privateFolder, "bundle-")), bundle = join(own, "fetched.bundle");
    const ids = new Set([...changed.map(([, id]) => id), ...heads]);
    const pack = (await read(["pack-objects", "--revs", "--delta-base-offset", "-q", join(own, "pack")], unread, folder, [...ids, ...[...before.values()].map(id => `^${id}`), ""].join("\n"))).trim();
    // The download took its time, so the refs of the project are read once more.
    const there = valuesOf(await refsIn(host.cwd, true)), stands = (name: string): boolean => there.get(name) === before.get(name);
    const left = changed.map(([name]) => name).filter(name => !stands(name) && there.get(name) !== now.get(name));
    const taken = changed.filter(([name]) => stands(name)).map(([name, id]) => ({ name, id, old: before.get(name) }));
    const inUse = taken.some(({ name }) => name.startsWith("refs/heads/")) ? await branchesInUse(repository) : new Set<string>();
    const held = taken.find(({ name }) => inUse.has(name));
    if (held) return { ok: false, output: `refusing to fetch into ${held.name}: it is checked out or in use\n${await whatMoved(taken)}`, started: false, left };
    const listed = [...taken.map(({ id }) => id), ...heads].map((id, at) => `${id} refs/ave/${at}`);
    writeFileSync(bundle, `${format === "sha1" ? "# v2 git bundle\n" : `# v3 git bundle\n@object-format=${format}\n`}${listed.join("\n")}\n\n`);
    if (pack === "") {
      const none = Buffer.from("PACK\0\0\0\x02\0\0\0\0", "latin1");
      appendFileSync(bundle, Buffer.concat([none, createHash(format).update(none).digest()]));
    } else await pipeline(createReadStream(join(own, `pack-${pack}.pack`)), createWriteStream(bundle, { flags: "a" }));
    // The objects first, under no name.
    const objects = inLines(listed.map((_line, at) => [`refs/ave/${at}`])).map(part => ["fetch", "--quiet", "--no-prune", "--no-prune-tags", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", bundle, ...part.flat()]);
    const done = await moveRefs("fetch", taken, own, objects);
    return { ...done, left };
  }

  /** A command line has a limit, so much work takes several. */
  async function inParts(commands: readonly (readonly string[])[], folder?: string): Promise<Ran> {
    let done: Ran = { ok: true, output: "", started: false };
    for (const part of inLines(commands)) if (done.ok) done = await host.runIsolatedGit(part, folder);
    return done;
  }

  /**
   * FETCH_HEAD as git wrote it in the private repository, because the isolated fetch would name Ave's own file there.
   * False where isolated commands cannot write, and where the folder changed meanwhile.
   */
  async function noteFetched({ control }: Repository, text: string): Promise<boolean> {
    if (!host.isolatedCanWrite(join(control, "FETCH_HEAD")) || text.split("\n").some(line => hasControlChars(line.replaceAll("\t", "")))) return false;
    try { await holdDir(control).writeFileAtomic("FETCH_HEAD", text); } catch (error) { if (error instanceof OwnedFsError) return false; throw error; }
    return true;
  }

  /**
   * What `git pull` does after its fetch. That command itself would need sh for the remote, and from a file it writes the file's private name into the
   * merge commit. `at` has the objects of both sides. `fork`: where the branch left the remote's, by the project's reflog before the fetch.
   */
  async function mergeWords(flags: readonly string[], { at, id, title, fork }: { at: string; id: string; title: string; fork: string | undefined }): Promise<string[]> {
    // Git reads the value, with its own idea of yes, no and empty.
    const value = async (key: string, known: readonly string[]): Promise<string | undefined> => {
      const { code, stdout } = await run(["config", "--type=bool-or-str", "--get", key]), found = stdout.replace(/\n$/u, "");
      if (code === 1) return undefined;
      return code === 0 && ["true", "false", ...known].includes(found) ? found : refuse(`The git setting ${shownKey(key)} has a value git does not know.`);
    };
    const rebases = ["merges", "m", "interactive", "i"], current = await branch();
    const head = (await run(["rev-parse", "--verify", "--quiet", "HEAD"])).stdout.trim();
    const holds = async (newer: string, older: string): Promise<boolean> => (await run(["merge-base", "--is-ancestor", older, newer], at)).code === 0;
    const forward = head === "" || await holds(id, head);
    const noRebase = flags.includes("--no-rebase"), rebase = noRebase ? "false"
      : (current === undefined ? undefined : await value(`branch.${current}.rebase`, rebases)) ?? await value("pull.rebase", rebases);
    const chosen = flags.findLast(flag => /^--(?:ff|no-ff|ff-only)$/u.test(flag)), setting = chosen === undefined ? await value("pull.ff", ["only"]) : undefined;
    // A choice on the command line is stronger than pull.ff=only, and that is stronger than a rebase.
    const ff = chosen ?? (setting === undefined ? undefined : setting === "only" ? noRebase ? "--ff" : "--ff-only" : setting === "false" ? "--no-ff" : "--ff");
    const merge = (...how: string[]): string[] => ["merge", "--no-edit", ...flags.filter(flag => flag !== "--no-rebase" && flag !== "--no-edit" && flag !== chosen), ...how, "-m", title, id];
    if (rebase === undefined || rebase === "false" || ff === "--ff-only") {
      // Without any choice git pull stops where both sides have commits of their own.
      return ff !== undefined ? merge(ff) : rebase === undefined && !forward && !await holds(head, id) ? merge("--ff-only") : merge();
    }
    if (forward) return merge("--ff-only");
    const merges = ["merges", "m"].includes(rebase);
    if (!merges && rebase !== "true") refuse("The git settings ask for a rebase that needs a person.");
    // What the remote has taken back does not come along.
    const onto = fork !== undefined && (await run(["merge-base", "--octopus", head, id, fork], at)).stdout.trim() !== fork ? ["--onto", id, fork] : [id];
    return ["rebase", ...flags.filter(flag => flag === "--quiet" || flag === "--verbose"), ...(merges ? ["--rebase-merges"] : []), ...onto];
  }

  /** After a push the project has every object, so an isolated git only sets the remote-tracking refs that git moved in the private repository. */
  async function track({ folder, remote, refs }: Mirror): Promise<Ran> {
    const before = valuesOf(refs), now = valuesOf(await refsIn(folder)), there = valuesOf(await refsIn(host.cwd, true));
    const moved = [...new Set([...before.keys(), ...now.keys()])].filter(name => name.startsWith(`refs/remotes/${remote}/`) && before.get(name) !== now.get(name)
      && there.get(name) === before.get(name));
    return moveRefs("push", moved.map(name => ({ name, id: now.get(name), old: before.get(name) })));
  }

  /**
   * Whether the remote's `old` really is an ancestor of `id`. Git believes a stored object, and an isolated command could have put another text under
   * its id, so every commit on the way is checked against its id.
   */
  async function follows(folder: string, id: string, old: string): Promise<boolean> {
    const ids = await read(["rev-list", "--ancestry-path", `${old}..${id}`], "The commits to push could not be read.", folder);
    const { code, stdout } = await host.git.run(folder, ["cat-file", "--batch"], { ...remoteGitCall(host.timeoutMs), exact: "latin1", stdin: `${ids}\n`, ...(host.signal ? { signal: host.signal } : {}) });
    const all = Buffer.from(code === 0 ? stdout : "", "latin1"), parents = new Map<string, string[]>();
    for (let at = 0; at < all.length;) {
      const line = all.indexOf("\n", at), [name = "", type, size = ""] = all.toString("latin1", at, line).split(" ");
      const text = all.subarray(line + 1, line + 1 + Number(size));
      if (line < 0 || type !== "commit" || createHash(name.length === 64 ? "sha256" : "sha1").update(`commit ${size}\0`).update(text).digest("hex") !== name) return refuse("The repository holds a commit whose text does not belong to its id.");
      parents.set(name, [...(text.toString("latin1").split("\n\n", 1)[0] ?? "").matchAll(/^parent ([0-9a-f]+)$/gmu)].map(([, parent = ""]) => parent));
      at = line + 2 + Number(size);
    }
    const seen = new Set([id]);
    for (const at of seen) for (const parent of parents.get(at) ?? []) seen.add(parent);
    return seen.has(old);
  }

  /** Writes settings without following a link: into a new file, which then takes the name of the real one. */
  async function writeSettings({ common }: Repository, entries: readonly (readonly [key: string, value: string])[]): Promise<void> {
    const folder = holdDir(common), path = join(common, "config");
    const version = folder.fileVersion("config"), text = folder.readFile("config");
    if (version === undefined || text === undefined) return refuse("The settings of the repository could not be read.");
    const was = lstatSync(path), stood = host.runBegan !== undefined && was.ctimeMs < host.runBegan || writtenByAve.get(path) === version;
    const own = mkdtempSync(join(host.privateFolder, "settings-")), copy = join(own, "config");
    writeFileSync(copy, text);
    for (const [key, value] of entries) await read(["config", "--file", copy, key, value], "The settings of the repository could not be written.");
    // The new file waits in the private folder, or for a project on another disk in the repository's hooks folder. Isolated commands cannot write to either.
    // A repository nested in the project is ordinary content on Linux and Windows, settings and hooks alike: there only the comparison below guards the file.
    const sameDisk = lstatSync(own).dev === lstatSync(common).dev;
    if (!sameDisk && lstatSync(join(common, "hooks"), { throwIfNoEntry: false })?.isSymbolicLink()) refuse("The project is on another disk than Ave's own folder and its .git/hooks is a link, so Ave has no safe place for the new settings file.");
    const staged = sameDisk ? holdDir(own) : folder.ensure("hooks");
    const changed = "The settings of the repository changed meanwhile.";
    const put = async (content: Buffer, over: string | undefined): Promise<{ whole: boolean; version: string | undefined }> => {
      const { fd, id } = staged.createFile("config.ave", { replace: true });
      try {
        try { writeFileSync(fd, content); fchmodSync(fd, was.mode & 0o777); } finally { closeSync(fd); }
        await folder.replaceFileFrom("config", staged, "config.ave", id, () => { if (folder.fileVersion("config") !== over) refuse(changed); });
      } finally { await staged.remove("config.ave"); }
      const now = folder.fileVersion("config");
      return { whole: folder.readFile("config")?.equals(content) === true, version: now };
    };
    const done = await put(readFileSync(copy), version);
    if (!done.whole) {
      // In the private folder nobody could reach the new file, so what stands there now was written later and is not Ave's to undo.
      if (sameDisk) refuse(changed);
      const back = await put(text, done.version).catch(() => undefined);
      refuse(`Another program changed the new settings file of the repository while Ave put it in place. ${back?.whole ? "Ave put the old settings back." : "Ave could not put the old settings back, so look at .git/config."}`);
    }
    // Only what Ave wrote is remembered as its own. A later write changes the version.
    if (stood && done.version !== undefined) writtenByAve.set(path, done.version);
  }

  async function push(asked: Extract<UnattendedGitStep, { kind: "push" }>): Promise<UnattendedGitResult> {
    if (asked.skipsHook) refuse("Ave does not push with --no-verify when nobody is there. Push without it.");
    const repository = await inspect();
    if (process.platform === "win32" && !asked.dryRun && hasHook(repository, "pre-push") && needsSh(repository.hooks.folder, "pre-push")) {
      refuse("The project's pre-push hook needs sh, which does not run on Windows when nobody is there. Nothing was pushed.");
    }
    const own = await mirror(repository, await remoteOf(repository, asked.remote, "push"), "push");
    const { remote, url, folder: at } = own;
    const fixed = ["--porcelain", "--no-signed", "--recurse-submodules=no"];
    const planned = await reach(["push", "--dry-run", ...fixed, ...asked.flags, remote, ...asked.refs], at);
    const rows = pushRows(planned.stdout);
    const stopped = rows.filter(({ flag }) => "!+-".includes(flag));
    if (stopped.length > 0) {
      const forced = stopped.some(({ flag }) => flag !== "!");
      return { ok: false, output: `${forced ? "Ave does not push what overwrites or deletes at the remote when nobody is there.\n" : ""}${listed(url, stopped)}` };
    }
    if (planned.code !== 0) return failed("push", url, planned.stderr);
    if (asked.dryRun) return { ok: true, output: listed(url, rows) };
    const updates: (PushRow & { id: string; old: string })[] = [];
    for (const row of rows) {
      if (row.flag === "=") continue;
      const id = await read(["rev-parse", "--verify", "--quiet", row.from], "A ref to push could not be read.", at);
      const before = /^([0-9a-f]{4,64})\.\./u.exec(row.summary)?.[1];
      const old = before === undefined ? "0".repeat(id.length) : await read(["rev-parse", "--verify", "--quiet", `${before}^{object}`], "A ref of the remote could not be read.", at);
      if (!COMMIT_ID.test(id) || !COMMIT_ID.test(old) || !row.to.startsWith("refs/")) refuse("A ref to push could not be read.");
      if (before !== undefined && !await follows(at, id, old)) refuse("Ave does not push what overwrites or deletes at the remote when nobody is there.");
      updates.push({ ...row, id, old });
    }
    let output = "";
    if (updates.length > 0) {
      if (hasHook(repository, "pre-push")) {
        const { folder, own: isolatedFinds } = repository.hooks;
        // The isolated shell may find another git than Ave does, so that one is asked.
        const asking = await host.runIsolatedGit([["--version"]]);
        const version = /^git version ((\d+)\.(\d+)\S*)/mu.exec(asking.output);
        if (!asking.ok || version === null) return { ok: false, output: `${asking.output.trimEnd()}\nThe pre-push hook could not be started. Nothing was pushed.`.trimStart() };
        if (Number(version[2]) < 2 || Number(version[2]) === 2 && Number(version[3]) < 40) return { ok: false, output: `Pushing with nobody there needs Git 2.40 or newer for a project with a pre-push hook. The isolated shell finds ${version[1]}. Nothing was pushed.` };
        const list = join(mkdtempSync(join(host.privateFolder, "hook-")), "updates");
        writeFileSync(list, updates.map(({ from, id, to, old }) => `${from} ${id} ${to} ${old}\n`).join(""));
        const hook = await host.runPrePush({ ...(isolatedFinds ? {} : { folder }), remote, url, list });
        output = hook.output.trim() === "" ? "" : `${hook.output.trimEnd()}\n`;
        if (!hook.ok) return { ok: false, output: `${output}${hookFailure(hook)} Nothing was pushed.` };
      }
      const sent = await reach(["push", ...fixed, "--no-follow-tags", ...asked.flags.filter(flag => flag === "--atomic"), remote, ...updates.map(({ id, to }) => `${id}:${to}`)], at);
      const answer = pushRows(sent.stdout).map(row => ({ ...row, from: updates.find(({ to }) => to === row.to)?.from ?? row.from }));
      if (sent.code !== 0) return answer.some(({ flag }) => flag === "!") ? { ok: false, output: output + listed(url, answer) } : failed("push", url, sent.stderr, output);
      output += listed(url, answer);
      const handed = await track(own);
      if (!handed.ok) output += `\nThe push arrived at the remote, so do not push again. Only the remote-tracking refs of the project could not all be moved.\n${handed.output}`;
    } else output = "Everything up-to-date";
    if (!asked.upstream) return { ok: true, output };
    const current = await branch();
    const upstreams = rows.flatMap(({ from, to }) => {
      const name = from === "HEAD" ? current : from.startsWith("refs/heads/") ? from.slice("refs/heads/".length) : undefined;
      return name === undefined || !to.startsWith("refs/heads/") ? [] : [{ name, to }];
    });
    try {
      if (upstreams.length > 0) await writeSettings(repository, upstreams.flatMap(({ name, to }) => [[`branch.${name}.remote`, remote], [`branch.${name}.merge`, to]] as const));
    } catch (error) {
      if (!(error instanceof Refusal || error instanceof OwnedFsError)) throw error;
      return { ok: false, output: `${output}\nThe push went through, but the upstream was not set. ${error instanceof Refusal ? error.message : "The repository changed while Ave worked with it."}` };
    }
    for (const { name, to } of upstreams) output += `\nbranch '${name}' set up to track '${remote}/${to.slice("refs/heads/".length)}'.`;
    return { ok: true, output };
  }

  async function fetch(asked: Extract<UnattendedGitStep, { kind: "fetch" }>): Promise<UnattendedGitResult> {
    const repository = await inspect();
    const output: string[] = [];
    let merge: string[] | undefined, heads = "";
    for (const name of asked.all ? remoteNames(repository) : [asked.remote]) {
      const own = await mirror(repository, await remoteOf(repository, name, "fetch"), "fetch");
      const { remote, url, folder: at } = own;
      const { code, stderr } = await reach(["fetch", "--no-prune", "--no-prune-tags", "--no-recurse-submodules", ...asked.flags, remote, ...asked.refs], at);
      if (code !== 0) return failed("fetch", url, stderr, output.map(line => `${line}\n`).join(""), inTheWay(own, stderr));
      const rows = stderr.split("\n").filter(line => /^ [ +*t=] \S.* -> \S+(?: {2}\([\w ]+\))?$/u.test(line) && !hasControlChars(line));
      const told = output.push([`From ${url}`, ...rows].join("\n")) - 1;
      const asks = async (key: string): Promise<string> => (await run(["config", "--type=bool", "--get", key])).stdout.trim();
      if ((await asks(`remote.${remote}.prune`) || await asks("fetch.prune")) === "true") {
        output.push(`The settings ask for pruning, but Ave removes no refs here. "git remote prune ${remote}" does it.`);
      }
      if (asked.flags.includes("--dry-run")) continue;
      const fetched = join(at, ".git", "FETCH_HEAD");
      const noted = existsSync(fetched) ? readFileSync(fetched, "utf8") : "";
      const wanted = noted.split("\n").flatMap(line => [/^([0-9a-f]{40,64})\t\t(?:branch '(.+?)' of )?/u.exec(line) ?? []].filter(found => found.length > 0));
      const [, id = "", branchName] = wanted[0] ?? [];
      const tracking = `refs/remotes/${remote}/${branchName}`;
      const fork = asked.merge === undefined || branchName === undefined ? "" : (await run(["merge-base", "--fork-point", tracking, "HEAD"])).stdout.trim();
      const handed = await handOver(repository, own, wanted.map(([, id = ""]) => id));
      // The rows tell what the private repository did, so they stand only where the project followed.
      if (!handed.ok) output[told] = `From ${url}`;
      if (!handed.ok) return { ok: false, output: `${output.join("\n")}\n${handed.output}\nWhat was fetched could not all be brought into the project.` };
      if (handed.left.length > 0) output.push(`Changed in the project meanwhile and left as it is: ${handed.left.join(", ")}`);
      heads += noted;
      if (!await noteFetched(repository, heads)) output.push("FETCH_HEAD was not written.");
      if (asked.merge === undefined) continue;
      if (wanted.length !== 1) refuse("The fetch names no single branch to merge. Name the remote and the branch.");
      // The commit goes by its id, as a name could stand for another one by now. The title is git's own for it; the address would be read as a path.
      const what = branchName === undefined ? noted.replace(/ of \S+\n?$/u, " of .\n") : `${id}\t\tremote-tracking branch '${remote}/${branchName}' of .\n`;
      const title = await read(["fmt-merge-msg", "--no-log"], "What was fetched could not be read.", host.cwd, what);
      merge = await mergeWords(asked.merge, { at, id, title, fork: COMMIT_ID.test(fork) ? fork : undefined });
    }
    return { ok: true, output: output.join("\n"), ...(merge === undefined ? {} : { merge }) };
  }

  async function author({ key, value }: Extract<UnattendedGitStep, { kind: "author" }>): Promise<UnattendedGitResult> {
    if (value.trim() === "" || value.length > 256 || value.startsWith("-") || hasControlChars(value) || /[<>]/u.test(value)) refuse("The author's name or address is not one git can use.");
    await writeSettings(await inspect(), [[key, value]]);
    return { ok: true, output: "" };
  }

  try {
    if (step.kind !== "author" && !step.refs.every(ref => REF_OPERAND.test(ref))) refuse("A ref of this command has a form that Ave does not use when nobody is there.");
    return await (step.kind === "push" ? push(step) : step.kind === "fetch" ? fetch(step) : author(step));
  } catch (error) {
    host.signal?.throwIfAborted();
    if (error instanceof Refusal) return { ok: false, output: error.message };
    if (error instanceof HostGitError) return { ok: false, output: error.reason === "held" ? "Another isolated command still works in this repository." : `git could not run: ${error.reason}` };
    if (error instanceof OwnedFsError) return { ok: false, output: "The repository changed while Ave worked with it." };
    throw error;
  }
}

/** Why the push stopped at its hook. Git reports a hook that it could not start much like one that refused, so only a command that never ran is told apart. */
function hookFailure({ started }: Ran): string {
  return started ? "The pre-push hook could not be started or did not pass." : "The pre-push hook could not be started.";
}

// The programs of Git for Windows that start like sh, by the name git takes from a script's first line, of which it reads 99 bytes.
const LIKE_SH = new Set(["", "sh", "bash", "dash", "ash", "ksh", "mksh", "zsh", "csh", "tcsh", "fish", "busybox", "env", "perl", "awk", "gawk", "sed"]);

/** Whether git on Windows starts the hook through sh or a program of its kind. What cannot be read counts as one. */
function needsSh(folder: string, event: string): boolean {
  if (!existsSync(join(folder, event))) return false;
  let bytes: Buffer | undefined;
  try { bytes = holdDir(folder).readFile(event); } catch (error) { if (!(error instanceof OwnedFsError)) throw error; }
  const start = bytes?.toString("latin1", 0, 99) ?? "";
  if (start.startsWith("MZ")) return false;
  const line = /^#!([^\r\n]*)\r?\n/u.exec(start)?.[1] ?? "";
  const program = line.slice(Math.max(line.lastIndexOf("/"), line.includes("/") ? -1 : line.lastIndexOf("\\")) + 1).split(/[ \t]/u, 1)[0] ?? "";
  return !/[\\/]/u.test(line) || LIKE_SH.has(program.toLowerCase().replace(/\.exe$/u, ""));
}

/** What each ref points to, from lines of `<id> <name>`. */
const valuesOf = (refs: readonly string[]): Map<string, string> => new Map(refs.filter(line => line !== "").map(line => [line.slice(line.indexOf(" ") + 1), line.slice(0, line.indexOf(" "))]));

/** The commands in parts that fit a command line of an isolated PowerShell, which travels encoded. */
function inLines(commands: readonly (readonly string[])[]): (readonly string[])[][] {
  const parts: (readonly string[])[][] = [];
  let length = Infinity;
  for (const command of commands) {
    const own = 60 + command.reduce((sum, word) => sum + word.length + 3, 0);
    if (length + own > 7_000) { parts.push([]); length = 0; }
    parts.at(-1)?.push(command);
    length += own;
  }
  return parts;
}
const versionAt = (path: string): string | undefined => holdDir(dirname(path)).fileVersion(basename(path));

/** A setting by its name, without the middle part: that can be an address. */
const shownKey = (key: string): string => `${key.slice(0, key.indexOf("."))}${key.slice(key.lastIndexOf("."))}`;

/** One setting in the form git reads back as the same value. */
function configLine({ key, value }: Pick<Setting, "key" | "value">): string {
  const quoted = (text: string): string => `"${text.replace(/["\\]/gu, "\\$&").replace(/\n/gu, "\\n").replace(/\t/gu, "\\t")}"`;
  const first = key.indexOf("."), last = key.lastIndexOf(".");
  return `[${key.slice(0, first)}${first === last ? "" : ` ${quoted(key.slice(first + 1, last))}`}]\n\t${key.slice(last + 1)} = ${quoted(value)}\n`;
}

interface PushRow { flag: string; from: string; to: string; summary: string }

function pushRows(porcelain: string): PushRow[] {
  return porcelain.split("\n").flatMap(line => {
    const [, flag, from = "", to = "", summary = ""] = /^([ +*=!-])\t([^\t:]*):([^\t]+)\t(.+)$/u.exec(line) ?? [];
    return flag === undefined || hasControlChars(summary) ? [] : [{ flag, from, to, summary }];
  });
}

function listed(url: string, rows: readonly PushRow[]): string {
  return [`To ${url}`, ...rows.map(({ flag, from, to, summary }) => ` ${flag} ${summary} ${from} -> ${to}`)].join("\n");
}

/** A ref that the remote no longer has may block a new one: `old` and `old/x` cannot both be. Git names only the new one. */
function inTheWay({ remote, refs }: Mirror, stderr: string): string | undefined {
  for (const [, wanted = ""] of stderr.matchAll(/^ ! \[[^\]\n]+\] +\S+ +-> (\S+) +\(unable to update local ref\)$/gmu)) {
    const there = [...valuesOf(refs).keys()].find(name => {
      const short = name.replace(/^refs\/(?:heads|tags|remotes)\//u, "");
      return short !== wanted && (`${wanted}/`.startsWith(`${short}/`) || `${short}/`.startsWith(`${wanted}/`));
    });
    if (there !== undefined && !hasControlChars(there + wanted)) return `${there} is in the way of ${wanted}. If the remote no longer has it, "git remote prune ${remote}" removes it.`;
  }
  return undefined;
}

function failed(what: string, url: string, stderr: string, before = "", reason?: string): UnattendedGitResult {
  const phrase = reason ?? KNOWN_FAILURE.exec(stderr)?.[0];
  return { ok: false, output: `${before}git ${what} failed for ${url}${phrase === undefined ? "" : `: ${phrase}`}` };
}
