import { completeRun, DiagnosticCompletionTimeoutError, observeDirectChild } from "./process-lifecycle.mjs";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { tmpdir } from "node:os";
import {
  verifyWindowsPathKindReceipt,
  windowsMxcKernelObjectsProbePath,
} from "../../scripts/lib/windows-path-kind-build.mjs";

export const PROBE_NAMES = ["node-ui", "loopback", "stdio-lifetime", "kernel-objects", "shell-ui", "ancestor-exposure", "egress-policy", "holder-mcp-stdio", "holder-hook-json"];

// Read the numeric entries from the owning policy without loading app code in a standalone probe.
export async function loadBudgets() {
  const source = await readFile(new URL("../../src/shared/tool-timeout-policy.ts", import.meta.url), "utf8");
  const entries = ["windowsAclHostStartupMs", "mxcRequestTransportMs", "pluginRetirementDrainMs", "processGroupPollMs"];
  return Object.fromEntries(entries.map((key) => {
    const value = source.match(new RegExp(`^  ${key}: ([\\d_]+),$`, "m"))?.[1];
    if (!value) throw new Error(`Unsupported timeout policy entry: ${key}`);
    return [key, Number(value.replaceAll("_", ""))];
  }));
}

export function windowsQuote(value) {
  if (value.includes("\0") || /[\r\n]/.test(value)) throw new Error("Invalid command argument");
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

export function parseOptions(argv) {
  const options = {};
  for (let at = 0; at < argv.length; at += 2) {
    const key = argv[at];
    if (!["--sdk-root", "--runtime", "--git-bash", "--git-root"].includes(key)
      || options[key.slice(2)] || !argv[at + 1] || !path.isAbsolute(argv[at + 1])) {
      throw new Error("Expected unique --sdk-root/--runtime/--git-bash/--git-root absolute paths");
    }
    options[key.slice(2)] = path.resolve(argv[at + 1]);
  }
  if (!options["sdk-root"] || !options.runtime) throw new Error("--sdk-root and --runtime are required");
  if (Boolean(options["git-bash"]) !== Boolean(options["git-root"])) throw new Error("Supply both --git-bash and --git-root");
  if (options["git-bash"] && !isWithin(options["git-bash"], options["git-root"])) throw new Error("Git Bash must be within --git-root");
  return options;
}

function isWithin(target, root) {
  const relative = path.relative(root, target);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}

export function safeEnvironment(temp) {
  const env = {};
  for (const key of ["SYSTEMROOT", "WINDIR", "COMSPEC", "PATH", "PATHEXT"]) {
    const actual = Object.keys(process.env).find((candidate) => candidate.toLowerCase() === key.toLowerCase());
    if (actual) env[key] = process.env[actual];
  }
  return { ...env, HOME: temp, USERPROFILE: temp, LOCALAPPDATA: temp,
    APPDATA: temp, TEMP: temp, TMP: temp, TMPDIR: temp, ELECTRON_RUN_AS_NODE: "1" };
}

export async function runProbe(name) {
  let verdict;
  try {
    if (!PROBE_NAMES.includes(name)) throw new Error("Unknown probe");
    if (process.platform !== "win32") {
      verdict = { probe: name, verdict: "unavailable", reason: "Windows interactive session required" };
    } else {
      const options = parseOptions(process.argv.slice(2));
      const budgets = await loadBudgets();
      const temp = await mkdtemp(path.join(tmpdir(), "ave-mxc-probes-"));
      const worker = fileURLToPath(new URL("./sdk-supervisor.mjs", import.meta.url));
      // The controller never loads the native SDK: even a native supervisor crash gets a JSON verdict.
      const env = { ...safeEnvironment(temp), MXC_PROBE_INPUT: JSON.stringify({ name, options, budgets, temp }) };
      const child = spawn(process.execPath, [worker], { cwd: temp, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      const completion = captureChild(child, budgets.windowsAclHostStartupMs * 12);
      completion.catch(() => {});
      await writeFile(path.join(temp, "driver.json"), JSON.stringify({ supervisorPid: child.pid, startedAt: new Date().toISOString(), supervisorPath: worker }));
      const result = await completion;
      try {
        const lines = result.stdout.trimEnd().split(/\r?\n/);
        const parsed = JSON.parse(lines.pop());
        if (lines.length) parsed.nativeDiagnostics = lines.join("\n");
        if (!cleanCapturedExit(result)) throw new Error("Supervisor failed");
        if (parsed.probe !== name || !["measured", "inconclusive", "error", "unavailable"].includes(parsed.verdict)) throw new Error("Invalid verdict");
        verdict = parsed;
      } catch {
        verdict = { probe: name, verdict: "error", reason: "Supervisor exited without a complete verdict",
          exitCode: result.code, signal: result.signal, timedOut: result.timedOut, transportError: result.transportError, stderr: result.stderr, temp, cleanupVerified: false };
      }
    }
  } catch (error) {
    verdict = { probe: name, verdict: "error", reason: String(error.message ?? error) };
  }
  process.stdout.write(JSON.stringify(verdict) + "\n");
  process.exitCode = verdict.verdict === "measured" ? 0 : 2;
}

export function cleanCapturedExit(result) {
  return result.code === 0 && result.signal === null && result.timedOut === false && result.transportClean === true;
}

export async function captureChild(child, timeoutMs) {
  let stdout = "", stderr = "", timedOut = false, final;
  const cap = 1024 * 1024;
  const completion = observeDirectChild(child);
  child.stdout?.on("data", (chunk) => { stdout = (stdout + chunk).slice(-cap); });
  child.stderr?.on("data", (chunk) => { stderr = (stderr + chunk).slice(-cap); });
  try {
    final = await completeRun({ ...completion, timeoutMs, onTimeout: () => child.kill() });
  } catch (error) {
    if (!(error instanceof DiagnosticCompletionTimeoutError)) throw error;
    timedOut = true;
    final = await completeRun({ ...completion, timeoutMs }).catch((failure) => {
      if (!(failure instanceof DiagnosticCompletionTimeoutError)) throw failure;
      return { exit: { code: null, signal: null }, transportError: failure.message };
    });
  }
  const result = { code: final.exit.code, signal: final.exit.signal, stdout, stderr, timedOut,
    processDeathVerified: final.processDeathVerified === true,
    transportClean: final.transportClean === true && final.processDeathVerified === true, transportError: final.transportError };
  if (final.exit.childError !== undefined) throw new Error(final.transportError, { cause: result });
  return result;
}

export async function spawnWithoutTelemetry(sdk, request, options) {
  if (options !== undefined || Object.hasOwn(request, "telemetry")) throw new Error("Probe telemetry must be omitted");
  return sdk.spawn(request);
}

const DEFAULT_REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const KERNEL_OBJECTS_PROBE_BUILD_HINT = "Build the fixture first with: bun run build:windows-path-kind --fixture";

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

// Pure-Node staging (zero koffi import) for standalone sdk-supervisor.mjs execution.
export async function stageKernelObjectsProbeExecutable(
  tempDir,
  {
    root = DEFAULT_REPO_ROOT,
    arch = process.arch,
    expectedReceiptSha256 = process.env.AVE_WINDOWS_PATH_KIND_RECEIPT_SHA256,
  } = {},
) {
  const resolvedRoot = path.resolve(root);
  const receiptSha = expectedReceiptSha256 && expectedReceiptSha256 !== "" ? expectedReceiptSha256 : undefined;
  let verified;
  try {
    verified = verifyWindowsPathKindReceipt(resolvedRoot, arch, {
      fixture: true,
      expectedReceiptSha256: receiptSha,
    });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      throw new Error(`Missing verified ave-mxc-kernel-objects-probe.exe or build receipt. ${KERNEL_OBJECTS_PROBE_BUILD_HINT}`, { cause: error });
    }
    throw error;
  }
  const expectedSha256 = verified?.mxcKernelObjectsProbeSha256;
  if (typeof expectedSha256 !== "string" || !/^[0-9a-f]{64}$/u.test(expectedSha256)) {
    throw new Error(`Build receipt is missing ave-mxc-kernel-objects-probe digest. ${KERNEL_OBJECTS_PROBE_BUILD_HINT}`);
  }
  const source = path.resolve(resolvedRoot, windowsMxcKernelObjectsProbePath(arch));
  const stat = lstatSync(source);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error("Kernel objects probe binary must be an ordinary regular file");
  }
  const fd = openSync(source, "r");
  let bytes;
  try {
    bytes = readFileSync(fd);
  } finally {
    closeSync(fd);
  }
  if (sha256Hex(bytes) !== expectedSha256) {
    throw new Error("Kernel objects probe binary does not match its verified receipt digest");
  }
  const executable = path.join(tempDir, "ave-mxc-kernel-objects-probe.exe");
  let written = false;
  try {
    await writeFile(executable, bytes, { flag: "wx" });
    written = true;
    const stagedSha256 = sha256Hex(await readFile(executable));
    if (stagedSha256 !== expectedSha256) {
      throw new Error("Staged kernel objects probe binary does not match its verified digest");
    }
    return { executable, sha256: expectedSha256 };
  } catch (error) {
    if (written) await rm(executable, { force: true });
    throw error;
  }
}
