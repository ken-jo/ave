import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, readSync } from "node:fs";
import { win32 } from "node:path";
import { admitLocalRoute, localFs, withLocalityDecision } from "../../shared/local-path-io.js";
import { analyzeShell } from "../../shared/shell-analysis.js";
import { SHELL_BUILTINS } from "../../shared/shell-command-names.js";
import { matchesWindowsConfigurationFacts } from "../../shared/windows-configuration-handles.js";
import { admitWindowsReparse, pinWindowsPaths } from "../../shared/windows-path-facts.js";
import { isPlainWindowsPathComponent } from "../../shared/windows-path-spelling.js";
import { stripExtendedPathPrefix } from "../sandbox-path-spelling.js";
import { deriveSandboxWritePaths } from "../sandbox-write-jail.js";
import { verifiedShellExecution, type VerifiedShellCommand } from "../verified-shell-command.js";
import { literalShellWord } from "./shell-exfiltration.js";

export interface ShellExecutableIdentity {
  readonly path: string;
  readonly identity: string;
  readonly sha256?: string;
}

interface GitBashLookup {
  readonly command: string;
  readonly cwd: string;
  readonly projectRoot: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly allowedDirectories: readonly string[];
  readonly sessionId?: string;
  readonly verifiedCommand?: VerifiedShellCommand;
}

export interface GitBashExecutableProof extends GitBashLookup {
  readonly executable: ShellExecutableIdentity;
  readonly program: string;
}

const MAX_HASH_BYTES = 64 * 1024 * 1024;
const MAX_PATH_ENTRIES = 256;
const STARTUP_ENV = /^(?:BASH_ENV|ENV|BASHOPTS|SHELLOPTS|BASH_FUNC_.*)$/i;
const BARE_PROGRAM = /^[a-z0-9][a-z0-9_-]*(?:\.exe)?$/i;

export function isShellExecutableIdentity(value: unknown): value is ShellExecutableIdentity {
  if (value === null || typeof value !== "object") return false;
  const { path, identity, sha256 } = value as Partial<ShellExecutableIdentity>;
  return typeof path === "string" && isSafeAbsolutePath(path)
    && typeof identity === "string"
    && (sha256 === undefined ? /^(?:file:\d+:\d+|sha256:[0-9a-f]{64})$/.test(identity)
      : /^file:\d+:\d+$/.test(identity) && typeof sha256 === "string" && /^[0-9a-f]{64}$/.test(sha256));
}

export function sameShellExecutable(a: ShellExecutableIdentity | undefined, b: ShellExecutableIdentity): boolean {
  return a !== undefined && win32.normalize(a.path).toLowerCase() === win32.normalize(b.path).toLowerCase()
    && a.identity === b.identity && b.sha256 !== undefined && a.sha256 === b.sha256;
}

export function gitBashExecutableCurrent(proof: GitBashExecutableProof): boolean {
  const current = resolveGitBashExecutable(proof);
  return current !== undefined && sameShellExecutable(current.executable, proof.executable);
}

/** The literal head of a single plain command, or undefined when the command is anything else. */
function plainCommandHead(command: string) {
  const analysis = analyzeShell(command, "bash");
  if (!analysis.ok) return undefined;
  const root = analysis.program;
  const node = root.kind === "sequence" && root.statements.length === 1 ? root.statements[0] : root;
  if (node?.kind !== "command" || node.assignments.length !== 0 || node.redirects.length !== 0 || node.testForm !== undefined) return undefined;
  const head = node.words[0];
  const program = head === undefined ? undefined : literalShellWord(head);
  return typeof program === "string" ? { node, program } : undefined;
}

function startsNoProgram(program: string): boolean {
  return SHELL_BUILTINS.has(program) || program === "time" || program === "coproc";
}

// Builtins and keywords that run other code: a command, a file, a string, a loaded builtin, a history entry, a trap, or a
// callback or command named in an option (jobs -x, mapfile/readarray -C, compgen/complete -C or -F, bind -x). Their
// head names no program, yet what they run may start one, so they are not reported as running inside the shell.
export const RUNS_OTHER_CODE: ReadonlySet<string> = new Set(["exec", "command", "builtin", "eval", "source", ".", "time", "coproc", "enable", "fc", "trap",
  "jobs", "mapfile", "readarray", "compgen", "complete", "bind"]);

/** A single plain command that runs inside the shell itself, so it starts no program file whose identity a rule could pin. */
export function isGitBashBuiltinCommand(command: string): boolean {
  const plain = plainCommandHead(command);
  return plain !== undefined && startsNoProgram(plain.program) && !RUNS_OTHER_CODE.has(plain.program);
}

/** `pwd` (optionally -L or -P) or `echo` with only literal words: one plain command that prints and touches no file or program. */
export function isLiteralPwdOrEcho(command: string, environment: Readonly<Record<string, string | undefined>>): boolean {
  if (Object.keys(environment).some(key => STARTUP_ENV.test(key))) return false;
  const plain = plainCommandHead(command);
  if (plain === undefined) return false;
  const words = plain.node.words.map(literalShellWord);
  if (!words.every((word): word is string => typeof word === "string")) return false;
  if (plain.program === "pwd") return words.length === 1 || (words.length === 2 && (words[1] === "-L" || words[1] === "-P"));
  return plain.program === "echo";
}

export function resolveGitBashExecutable(lookup: GitBashLookup): GitBashExecutableProof | undefined {
  const { command, environment, verifiedCommand, cwd } = lookup;
  if (Object.keys(environment).some(key => STARTUP_ENV.test(key))) return undefined;
  const plain = plainCommandHead(command);
  if (plain === undefined || startsNoProgram(plain.program)) return undefined;
  const { program } = plain;
  try {
    return withLocalityDecision(() => {
      const executable = resolveProgram(program, lookup);
      if (executable === undefined) return undefined;
      if (verifiedCommand !== undefined) {
        const verified = verifiedShellExecution(verifiedCommand, { command, cwd, dialect: "bash" });
        if (verified === undefined || win32.relative(verified.executable, executable.path) !== "") return undefined;
      }
      return Object.freeze({ ...lookup, allowedDirectories: Object.freeze([...lookup.allowedDirectories]), program, executable });
    });
  } catch {
    // A failed proof requires a new attended decision.
    return undefined;
  }
}

function resolveProgram(program: string, lookup: GitBashLookup): ShellExecutableIdentity | undefined {
  const { environment, cwd, projectRoot } = lookup;
  const writeRoots = [projectRoot, cwd, ...deriveSandboxWritePaths({ allowedDirectories: lookup.allowedDirectories }, lookup.sessionId)];
  const pathEntries = Object.entries(environment).filter(([key]) => key.toUpperCase() === "PATH");
  const msysPath = /^\/([a-z])\/(.+)$/i.exec(program);
  const absoluteProgram = msysPath ? `${msysPath[1]}:/${msysPath[2]}`
    : /^[a-z]:\//i.test(program) ? program : undefined;
  let paths: string[];
  if (absoluteProgram === undefined) {
    const searchPath = pathEntries.length === 1 ? pathEntries[0]?.[1] : undefined;
    if (!BARE_PROGRAM.test(program) || searchPath === undefined) return undefined;
    paths = searchPath.split(";");
  } else {
    if (!isSafeAbsolutePath(absoluteProgram)) return undefined;
    paths = [win32.dirname(absoluteProgram)];
  }
  if (paths.length === 0 || paths.length > MAX_PATH_ENTRIES || paths.some(path => !isSafeAbsolutePath(path))) return undefined;

  const name = absoluteProgram === undefined ? program : win32.basename(absoluteProgram);
  const hasExeSuffix = /\.exe$/i.test(name);
  const groups = paths.map(dir => hasExeSuffix ? [win32.join(dir, name)] : [win32.join(dir, name), win32.join(dir, `${name}.exe`)]);
  for (const group of groups) {
    const candidates = group.map(path => {
      if (!isSafeAbsolutePath(path)) throw new Error("Unverifiable executable path");
      const route = admitLocalRoute(path, { projectMissing: true, rejectDanglingLink: true });
      const physical = route.physical;
      if (physical === undefined || route.followedLink || writeRoots.some(root => contains(root, path) || contains(root, physical))) {
        throw new Error("Unverifiable executable location");
      }
      return { path, route };
    });
    const existing = candidates.filter(({ route }) => localFs.lstat(route.verdict) !== undefined);
    const candidate = existing[0];
    if (candidate === undefined) continue;
    if (existing.length !== 1 || !/\.exe$/i.test(candidate.path)) return undefined;
    return proveExecutable(candidate.path, candidate.route.verdict, writeRoots);
  }
  return undefined;
}

function isSafeAbsolutePath(path: string): boolean {
  const drivePath = /^[a-z]:[\\/](.*)$/i.exec(path)?.[1];
  if (drivePath === undefined) return false;
  const components = drivePath.replace(/[\\/]$/, "");
  return components === "" || components.split(/[\\/]/u).every(isPlainWindowsPathComponent);
}

function contains(root: string, path: string): boolean {
  const relative = win32.relative(root, path);
  return relative !== ".." && !relative.startsWith("..\\") && !win32.isAbsolute(relative);
}

function proveExecutable(path: string, verdict: ReturnType<typeof admitLocalRoute>["verdict"], writeRoots: readonly string[]): ShellExecutableIdentity | undefined {
  const fd = localFs.open(verdict, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.size > BigInt(MAX_HASH_BYTES)) return undefined;
    const sha256 = hashExecutable(fd, before.size);
    if (sha256 === undefined) return undefined;
    const after = fstatSync(fd, { bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) return undefined;

    // Pin the name afresh while the hashed handle is still open.
    const [facts] = pinWindowsPaths([path]);
    if (facts?.exists !== true || facts.directory || facts.canonical === null || facts.volumeSerial === null
        || facts.fileId === null || BigInt(facts.fileId) === 0n || admitWindowsReparse(facts, "grant") !== true
        || !matchesWindowsConfigurationFacts(before, { path, facts, changeTimeRequired: true })) return undefined;
    const target = stripExtendedPathPrefix(facts.canonical);
    if (win32.relative(path, target) !== "" || writeRoots.some(root => contains(root, target))) return undefined;

    // The matched pathname pin also carries the full-width identity stored in existing rules.
    const identity = `file:${BigInt(facts.volumeSerial)}:${BigInt(facts.fileId)}`;
    return Object.freeze({ path: target, identity, sha256 });
  } finally { closeSync(fd); }
}

function hashExecutable(fd: number, size: bigint): string | undefined {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let total = 0;
  for (;;) {
    const bytes = readSync(fd, buffer, 0, buffer.length, null);
    if (bytes === 0) break;
    total += bytes;
    if (total > MAX_HASH_BYTES) return undefined;
    hash.update(buffer.subarray(0, bytes));
  }
  return size === BigInt(total) ? hash.digest("hex") : undefined;
}
