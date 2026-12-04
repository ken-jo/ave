import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, readSync } from "node:fs";
import { win32 } from "node:path";
import { admitLocalRoute, localFs, withLocalityDecision } from "../../shared/local-path-io.js";
import { analyzeShell } from "../../shared/shell-analysis.js";
import { SHELL_BUILTINS } from "../../shared/shell-command-names.js";
import { isPlainWindowsPathComponent } from "../../shared/windows-path-spelling.js";
import { admitWindowsLookupPaths } from "../admitted-obligation.js";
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

export function resolveGitBashExecutable(lookup: GitBashLookup): GitBashExecutableProof | undefined {
  const { command, environment, verifiedCommand, cwd } = lookup;
  const analysis = analyzeShell(command, "bash");
  if (!analysis.ok || Object.keys(environment).some(key => STARTUP_ENV.test(key))) return undefined;
  const root = analysis.program;
  const node = root.kind === "sequence" && root.statements.length === 1 ? root.statements[0] : root;
  if (node?.kind !== "command" || node.assignments.length !== 0 || node.redirects.length !== 0 || node.testForm !== undefined) return undefined;
  const head = node.words[0];
  const program = head === undefined ? undefined : literalShellWord(head);
  if (typeof program !== "string" || SHELL_BUILTINS.has(program) || program === "time" || program === "coproc") return undefined;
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
    const row = admitWindowsLookupPaths([candidate.path], "preview").get(candidate.path);
    if (row?.kind !== "file" || row.identity === null || BigInt(row.identity.fileId) === 0n
        || row.changeTime === null || win32.relative(candidate.path, row.target) !== ""
        || writeRoots.some(root => contains(root, row.target))) return undefined;
    const sha256 = hashExecutable(candidate.route.verdict);
    if (sha256 === undefined) return undefined;
    const after = admitWindowsLookupPaths([candidate.path], "preview").get(candidate.path);
    if (after?.kind !== "file" || after.identity?.fileId !== row.identity.fileId
        || after.identity.volumeSerial !== row.identity.volumeSerial || after.changeTime !== row.changeTime
        || win32.relative(row.target, after.target) !== "") return undefined;
    const identity = `file:${BigInt(row.identity.volumeSerial)}:${BigInt(row.identity.fileId)}`;
    return Object.freeze({ path: row.target, identity, sha256 });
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

function hashExecutable(verdict: ReturnType<typeof admitLocalRoute>["verdict"]): string | undefined {
  const fd = localFs.open(verdict, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.size > BigInt(MAX_HASH_BYTES)) return undefined;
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
    const after = fstatSync(fd, { bigint: true });
    return before.size === BigInt(total) && before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs
      ? hash.digest("hex") : undefined;
  } finally { closeSync(fd); }
}
