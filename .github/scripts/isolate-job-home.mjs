// Isolate every job path from the account profile. Native Windows fixtures also
// need the system volume's aliases and trusted volume-root ownership.
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { windowsPowerShellEnv, windowsPowerShellPath } from "../../scripts/lib/windows-powershell-env.mjs";
import { assertNoJobRootWriters, diagnoseJobRoot, inspectJobRootHolders } from "./job-root-diagnostic.mjs";
import { JOB_RECEIPTS } from "./run-in-job.mjs";

function systemVolume(systemRoot) {
  const root = typeof systemRoot === "string" ? win32.parse(systemRoot).root : "";
  if (!/^[a-z]:\\$/i.test(root)) throw new Error("Job isolation requires a local system volume");
  return root;
}

// Windows PowerShell 5.1 resolves an autoloaded cmdlet by analyzing every module
// listed before the one that exports it, so the built-in modules come first. 5.1
// inserts Program Files ahead of $PSHOME unless the path already names it, so it
// is listed last.
function windowsPowerShellModulePath(systemRoot) {
  return [win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "Modules"),
    win32.join(systemVolume(systemRoot), "Program Files", "WindowsPowerShell", "Modules")].join(";");
}

// Without an inherited PSModuleAnalysisCachePath, each PowerShell edition keeps
// its module analysis cache under the profile's AppData\Local, which must exist or
// the cache falls back to the current directory. An inherited value (hosted
// images point it at their prebuilt cache) passes through untouched.
export function jobDirectories(assignments) {
  const receipts = assignments.HOME && assignments.AVE_CI_JOB_ROOT && win32.join(assignments.AVE_CI_JOB_ROOT, JOB_RECEIPTS);
  const profileLocal = assignments.LOCALAPPDATA && win32.join(assignments.HOME, "AppData", "Local");
  return [assignments.HOME, assignments.TEMP, assignments.LOCALAPPDATA, assignments.APPDATA, profileLocal, receipts]
    .filter(Boolean);
}

export function analysisCacheReport(env) {
  const inherited = Object.entries(env).find(([key]) => /^psmoduleanalysiscachepath$/iu.test(key))?.[1];
  return `PSModuleAnalysisCachePath (inherited) = ${inherited ?? "unset"}`;
}

function runJobRootCommand(command, args, options) {
  const executable = command === "powershell.exe" ? windowsPowerShellPath()
    : win32.join(process.env.SystemRoot, "System32", command);
  return execFileSync(executable, args, options);
}

export function hardenWindowsJobRoot(root, run = runJobRootCommand) {
  // Cold Windows PowerShell start-up on a loaded hosted runner has exceeded 10 s; 60 s keeps the step bounded.
  const options = { encoding: "utf8", windowsHide: true, stdio: "pipe", timeout: 60_000 };
  const identity = run("whoami.exe", ["/user", "/fo", "csv", "/nh"], options);
  const sids = identity.trim().split(",").map(field => field.trim().replace(/^"|"$/g, ""))
    .filter(field => /^S-/.test(field));
  if (sids.length !== 1 || !/^S-1-5-21-[0-9]+-[0-9]+-[0-9]+-[0-9]+$/.test(sids[0])) {
    throw new Error("Job isolation requires a valid current account SID");
  }
  const principals = [sids[0], "S-1-5-18", "S-1-5-32-544"];
  // Reset explicit grants too: removing inheritance alone leaves foreign explicit rules.
  run("icacls.exe", [root, "/reset"], options);
  run("icacls.exe", [root, "/inheritance:r", "/grant:r",
    ...principals.map(sid => `*${sid}:(OI)(CI)F`)], options);
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$acl = Get-Acl -LiteralPath '${root.replaceAll("'", "''")}'`,
    "@{ protected = $acl.AreAccessRulesProtected; rules = @($acl.Access | ForEach-Object {",
    "@{ sid = $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value;",
    "rights = [int]$_.FileSystemRights; type = [int]$_.AccessControlType; inherited = $_.IsInherited;",
    "inheritance = [int]$_.InheritanceFlags; propagation = [int]$_.PropagationFlags }",
    "}) } | ConvertTo-Json -Depth 4 -Compress",
  ].join("\n");
  const acl = JSON.parse(run("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64")], { ...options, env: windowsPowerShellEnv() }));
  if (acl.protected !== true || !Array.isArray(acl.rules) || acl.rules.length !== principals.length
    || new Set(acl.rules.map(rule => rule.sid)).size !== principals.length
    || acl.rules.some(rule => !principals.includes(rule.sid) || rule.rights !== 0x1f01ff
      || rule.type !== 0 || rule.inherited !== false || rule.inheritance !== 3 || rule.propagation !== 0)) {
    throw new Error("Job isolation requires a protected DACL with only the current account, system and administrators");
  }
}

function createOwnedJobRoot(prefix, create, readIdentity, publish) {
  const root = create(prefix);
  try {
    publish({ AVE_CI_JOB_ROOT: root, AVE_CI_JOB_ROOT_IDENTITY: "unknown" });
  } catch (cause) {
    throw new Error(`Cannot publish cleanup for the new job root. Directory left at ${root}`, { cause });
  }
  try {
    const identity = readIdentity(root);
    if (!isJobRootIdentity(identity)) throw new Error("Invalid directory identity");
    return { root, identity };
  } catch (cause) {
    throw new Error(`Cannot verify ownership of the new job root. Directory left at ${root}`, { cause });
  }
}

/**
 * Setup rollback runs before any contained step, so it skips the receipt ledger
 * and otherwise shares the cleanup quarantine: the process scan refuses on a
 * match or an unfinished scan, then the root is renamed to a tombstone,
 * re-verified and removed. The cleanup residual applies: deletion stays scoped
 * to the verified root, and a successful rollback does not prove that every
 * external holder has exited.
 */
export async function isolationAssignments(
  { platform, runnerTemp, systemRoot }, create = mkdtempSync, harden = hardenWindowsJobRoot,
  readIdentity = readJobRootIdentity, publish = () => {}, run, diagnostic,
) {
  const windows = platform === "win32";
  const paths = windows ? win32 : posix;
  const { root, identity } = windows
    ? createOwnedJobRoot(paths.join(systemVolume(systemRoot), "ave-ci-"), create, readIdentity, publish)
    : { root: runnerTemp };
  try {
    if (windows) harden(root);
    const home = paths.join(root, "home");
    const temp = paths.join(root, "tmp");
    // Leave room for confined-process socket names and their terminators.
    if (platform === "darwin" && Buffer.byteLength(temp) + 32 > 103) {
      throw new Error("Job temp directory is too long for a Unix socket path");
    }
    const values = {
      HOME: home, USERPROFILE: home, AVE_HOME: paths.join(home, ".ave"),
      TMPDIR: temp, TEMP: temp, TMP: temp,
      ...(windows ? {
        LOCALAPPDATA: paths.join(home, "local-app-data"), APPDATA: paths.join(home, "app-data"),
        // Native command fixtures need plain drive-path components.
        AVE_TEST_TMP_ROOT: paths.join(home, "ave-test-tmp"),
        // Runner-image module folders are left out: a step that needs such a module
        // imports it by full path or extends PSModulePath itself.
        PSModulePath: windowsPowerShellModulePath(systemRoot),
        AVE_CI_JOB_ROOT: root, AVE_CI_JOB_ROOT_IDENTITY: identity,
      } : {}),
    };
    publish(values);
    return values;
  } catch (error) {
    if (windows) {
      try {
        await removeOwnedRoot(root, identity, { readIdentity, rename: renameSync, remove: rmSync, run, diagnostic });
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], "Job isolation setup and rollback failed");
      }
    }
    throw error;
  }
}

export function validateJobHomeRoot(root, systemRoot) {
  const volume = systemVolume(systemRoot);
  if (typeof root !== "string" || !win32.isAbsolute(root) || win32.dirname(root).toLowerCase() !== volume.toLowerCase()
    || !/^ave-ci-[a-z0-9]{6}$/i.test(win32.basename(root)) || win32.normalize(root) !== root) {
    throw new Error("Cleanup requires an isolated job root directly on the system volume");
  }
  return root;
}

function readJobRootIdentity(root) {
  const entry = lstatSync(root, { bigint: true });
  if (!entry.isDirectory() || entry.isSymbolicLink() || entry.ino === 0n
    || realpathSync.native(root).toLowerCase() !== root.toLowerCase()) {
    throw new Error("Cleanup requires an unchanged isolated job root");
  }
  return `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`;
}

function isJobRootIdentity(identity) {
  return typeof identity === "string" && /^\d+:\d+:\d+$/u.test(identity);
}

function assertOwnedRoot(root, identity, readIdentity) {
  if (!isJobRootIdentity(identity)) {
    throw new Error(`Cannot clean up job root ${root}: directory identity is unknown or invalid`);
  }
  let currentIdentity;
  try {
    currentIdentity = readIdentity(root);
  } catch (cause) {
    throw new Error(`Cleanup requires an unchanged isolated job root. Could not read directory identity at ${root}`, { cause });
  }
  if (currentIdentity !== identity) {
    throw new Error(`Cleanup requires an unchanged isolated job root. Directory identity changed at ${root}`);
  }
}

export function assertIsolatedWindowsJobProfile(env = process.env) {
  if (env.GITHUB_ACTIONS !== "true" || env.RUNNER_ENVIRONMENT !== "github-hosted" || env.RUNNER_OS !== "Windows") {
    throw new Error("Live installer tests require a hosted Windows CI runner");
  }
  const root = env.AVE_CI_JOB_ROOT;
  const identity = env.AVE_CI_JOB_ROOT_IDENTITY;
  if (!root || !isJobRootIdentity(identity)) {
    throw new Error("Live installer tests require AVE_CI_JOB_ROOT and AVE_CI_JOB_ROOT_IDENTITY from CI isolation");
  }
  validateJobHomeRoot(root, env.SystemRoot);
  const profilePaths = ["USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA"];
  for (const name of profilePaths) {
    const path = env[name];
    const relative = path && win32.relative(root, path);
    if (!path || !win32.isAbsolute(path) || win32.normalize(path) !== path ||
      !relative || relative === ".." || relative.startsWith("..\\") || win32.isAbsolute(relative)) {
      throw new Error(`Live installer tests require ${name} inside the isolated CI job root`);
    }
  }
  assertOwnedRoot(root, identity, readJobRootIdentity);
  for (const name of profilePaths) {
    const path = env[name];
    if (realpathSync.native(path).toLowerCase() !== path.toLowerCase() || !lstatSync(path).isDirectory()) {
      throw new Error(`Live installer tests require ${name} to be an unchanged directory inside the isolated CI job root`);
    }
  }
}

function readJobReceipts(directory) {
  return readdirSync(directory, { withFileTypes: true }).map(entry => ({
    name: entry.name, text: entry.isFile() ? readFileSync(win32.join(directory, entry.name), "utf8") : undefined,
  }));
}

// The receipt name of a contained-step manifest entry: <step slug>-<position>.receipt.
const RECEIPT_RE = /^([a-z0-9]+(?:-[a-z0-9]+)*-[1-9][0-9]*)\.receipt$/u;

function receiptProblem(name, identity, text) {
  const step = RECEIPT_RE.exec(name)?.[1];
  if (step === undefined || typeof text !== "string") return "is not a contained-step receipt";
  if (text === `${step}\n${identity}\n0`) return undefined;
  const [id, owner] = text.split("\n");
  if (id !== step) return "names another step";
  if (owner !== identity) return "names another job root";
  return "has no zero verdict";
}

// Only steps that started have receipts: the wrapper registers each one before launch.
function assertContainedSteps(root, identity, readReceipts) {
  let receipts;
  try {
    receipts = readReceipts(win32.join(root, JOB_RECEIPTS));
  } catch (cause) {
    throw new Error(`Cannot clean up job root ${root}: the job receipt ledger is unreadable`, { cause });
  }
  const problems = receipts.flatMap(({ name, text }) => {
    const problem = receiptProblem(name, identity, text);
    return problem ? [`${JSON.stringify(name)} ${problem}`] : [];
  });
  if (problems.length > 0) {
    throw new Error([`Cannot clean up job root ${root}: ${problems.length} job receipt ledger entries are unproven`,
      ...problems.slice(0, 20).map(problem => `receipt ${problem}`)].join("\n"));
  }
}

const RENAME_ATTEMPTS = 3;
const RENAME_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

// Quarantine: verify identity, rename to a fresh tombstone, verify it, then remove only the tombstone.
async function removeOwnedRoot(root, identity, { readIdentity, rename, remove, readReceipts, run, diagnostic }) {
  assertOwnedRoot(root, identity, readIdentity);
  if (readReceipts) assertContainedSteps(root, identity, readReceipts);
  let warnings = await assertNoJobRootWriters(root, run);
  assertOwnedRoot(root, identity, readIdentity);
  let tombstone;
  for (let attempt = 1; ; attempt++) {
    tombstone = `${root}.cleanup-${randomUUID()}`;
    try {
      rename(root, tombstone);
      break;
    } catch (cause) {
      const renameFailure = () => new Error(
        `Cannot clean up job root ${root}: rename to ${tombstone} failed (${cause?.message ?? cause}). Directory left in place.`, { cause });
      if (attempt < RENAME_ATTEMPTS && RENAME_RETRY_CODES.has(cause?.code)) {
        // A refused rename means a handle may still be open under the root. Retry only after an
        // exhaustive inspection finds no file holder or writer, then a fresh complete writer scan.
        const failure = `Cleanup rename attempt ${attempt} of ${RENAME_ATTEMPTS} failed with ${cause.code}`;
        const holders = await inspectJobRootHolders(root, run);
        if (!holders.clear) {
          writeFailureDiagnostics(cause, [`${failure}; the inspection was not exhaustive or found a holder or writer`, ...holders.evidence], diagnostic);
          throw renameFailure();
        }
        let rescan;
        try {
          rescan = await assertNoJobRootWriters(root, run);
        } catch (error) {
          throw new Error(`${error.message}\n${failure}`, { cause: error });
        }
        warnings = [...warnings, `${failure}; an exhaustive inspection and a new writer scan found no holder or writer`, ...rescan];
        assertOwnedRoot(root, identity, readIdentity);
        continue;
      }
      await reportCleanupFailure(root, cause, { run, diagnostic });
      throw renameFailure();
    }
  }
  try {
    assertOwnedRoot(tombstone, identity, readIdentity);
  } catch (cause) {
    throw new Error(`Cleanup requires an unchanged isolated job root. Directory left at ${tombstone}`, { cause });
  }
  try {
    await diagnoseCleanupFailure(tombstone, () => remove(tombstone, { recursive: true, force: true }), { run, diagnostic });
  } catch (cause) {
    throw new Error(`Cannot clean up job root ${root}: removing ${tombstone} failed (${cause?.message ?? cause}). Remaining entries left at ${tombstone}.`, { cause });
  }
  writeCleanupDiagnostics(warnings, diagnostic);
}

function writeCleanupLog(lines) {
  // A synchronous stderr sink can stall the writer without holding up cleanup.
  const writer = spawn(process.execPath, ["-e", "process.stdin.pipe(process.stderr)"],
    { stdio: ["pipe", "ignore", 2], windowsHide: true });
  const deadline = setTimeout(() => {
    writer.stdin.destroy();
    writer.unref();
  }, 250).unref();
  writer.on("error", () => {});
  writer.stdin.on("error", () => {});
  writer.once("close", () => clearTimeout(deadline));
  writer.stdin.end(lines.join("\n") + "\n");
}

function writeCleanupDiagnostics(lines, diagnostic) {
  if (lines.length === 0) return;
  try {
    if (diagnostic) lines.forEach(line => diagnostic(line));
    else writeCleanupLog(lines);
  } catch { /* Diagnostic output must not change the cleanup result. */ }
}

/**
 * Every receipt in the ledger is a contained step that the wrapper registered
 * before launch. Each must name its step and this job root and prove its closed
 * kill-on-close job empty; any other entry refuses. A step that never started
 * leaves no receipt, and cleanup reads no manifest. Receipts target accidental
 * lingering writers; deliberate forgery by a test running as the same CI
 * account is out of scope. A receipt attests only to the step's descendants.
 * The sandbox helper's runner and payload start through the logon service in
 * jobs of their own, so the process scan is the authoritative check for
 * service-created processes: the runner's image is the helper copy in TEMP
 * under the root, and the payload matches by cwd or argument. One pass over
 * every process (image, command line, cwd) refuses on a match or an unfinished
 * scan and lists unreadable values. The verified root is renamed to
 * <root>.cleanup-<uuid>, re-verified and removed. A sharing failure on rename
 * means a handle may still be open under the root, so it is retried a bounded
 * number of times, each only after the full inspection (entries, native file
 * holders and processes) finishes within all of its bounds with no holder or
 * writer and a new complete writer scan agrees. A root with more entries or files
 * than that inspection covers refuses with the rename error, as does the last
 * rename failure; any removal failure refuses with its error.
 * Residual: the holder lookup covers files only, so a directory handle held under
 * the root by an outside process (a watcher, say) is not seen before a rename
 * retry; that retry fails again and refuses with the rename error.
 * Residual: a DCOM-launched process that holds only data files under the root
 * with delete sharing, and has no image, cwd or argument reference there, is
 * not detected; nor is a sandbox payload that outlives its runner while its
 * image and arguments are outside the root and its cwd is outside or
 * unreadable. Such a writer can keep running while its files are marked for
 * deletion or unlinked, so a successful cleanup does not prove that every
 * external holder has exited. Under this model deletion stays scoped to the
 * verified job root.
 */
export async function cleanupWindowsJobRoot(root, {
  systemRoot = process.env.SystemRoot, identity = process.env.AVE_CI_JOB_ROOT_IDENTITY,
  readIdentity = readJobRootIdentity, rename = renameSync, remove = rmSync, readReceipts = readJobReceipts,
  run, diagnostic,
} = {}) {
  validateJobHomeRoot(root, systemRoot);
  await removeOwnedRoot(root, identity, { readIdentity, rename, remove, readReceipts, run, diagnostic });
}

export async function diagnoseCleanupFailure(root, remove, options) {
  try {
    remove();
  } catch (error) {
    await reportCleanupFailure(root, error, options);
    throw error;
  }
}

function failureHeader(error) {
  return `Job root cleanup failed: code=${JSON.stringify(error.code)} syscall=${JSON.stringify(error.syscall)} path=${JSON.stringify(error.path)}`;
}

function writeFailureDiagnostics(error, evidence, diagnostic) {
  const lines = [failureHeader(error), ...evidence];
  setImmediate(() => writeCleanupDiagnostics(lines, diagnostic));
}

async function reportCleanupFailure(root, error, { run, diagnostic } = {}) {
  const lines = [];
  try {
    await diagnoseJobRoot(root, line => lines.push(line), run);
  } catch { lines.push("Cleanup diagnostic failed or timed out"); }
  writeFailureDiagnostics(error, lines, diagnostic);
}
async function main() {
  if (process.argv.includes("--cleanup")) {
    await cleanupWindowsJobRoot(process.env.AVE_CI_JOB_ROOT);
    return;
  }
  const { RUNNER_TEMP: runnerTemp, GITHUB_ENV: githubEnv, SystemRoot: systemRoot } = process.env;
  if (!runnerTemp || !githubEnv) throw new Error("RUNNER_TEMP and GITHUB_ENV must be set");
  const values = await isolationAssignments({ platform: process.platform, runnerTemp, systemRoot },
    mkdtempSync, hardenWindowsJobRoot, readJobRootIdentity, assignments => {
      for (const path of jobDirectories(assignments)) mkdirSync(path, { recursive: true });
      appendFileSync(githubEnv, Object.entries(assignments).map(([name, value]) => `${name}=${value}\n`).join(""));
    });
  for (const [name, value] of Object.entries(values)) console.log(`${name} = ${value}`);
  if (process.platform === "win32") console.log(analysisCacheReport(process.env));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
