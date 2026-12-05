// Status probes use the verified binary descriptor and run asynchronously to keep the main process responsive.
import { windowsPowerShellEnv } from "../shared/windows-powershell-env.js";
import { win32SystemBinary } from "../shared/windows-system-path.js";
import type { SandboxWindowsStatusInfo } from "../shared/sandbox-capability-info.js";
import type { SrtWinSpawn } from "@anthropic-ai/sandbox-runtime";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { prepareSrtWinExecutable, SrtWinIntegrityError } from "./srt-win-integrity.js";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import {
  DEFAULT_WINDOWS_PROXY_PORT_RANGE,
  getWindowsProfileReadDenyWarnings,
  getVendoredSrtWinExePath,
  rewriteAsarPathToUnpacked,
} from "./asrt-sandbox.js";

type WindowsUserState = NonNullable<SandboxWindowsStatusInfo["userState"]>;
type WindowsWfpState = NonNullable<SandboxWindowsStatusInfo["wfpState"]>;

interface AsrtWindowsSandboxUserStatusLike {
  readonly provisioned?: boolean;
  readonly sid?: string;
  readonly groupExists?: boolean;
  readonly inBuiltinUsers?: boolean;
  readonly inSandboxGroup?: boolean;
  readonly hiddenFromLogon?: boolean;
  readonly credPresent?: boolean;
}

interface AsrtWindowsWfpStatusLike {
  readonly state?: unknown;
}

type VerifyWindowsWfpEgressFn = (opts?: {
  readonly proxyPortRange?: readonly [number, number];
  readonly srtWin?: SrtWinSpawn;
}) => Promise<unknown>;

interface ExecFileOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly windowsHide?: boolean;
}

type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
  callback: (error: Error | null) => void,
) => unknown;

interface AsrtWindowsAclDependencies {
  readonly execFile?: ExecFileFn;
  readonly pathExists?: (path: string) => boolean;
  readonly resolvePackageRoot?: () => string;
  readonly systemRoot?: string;
  readonly warn?: (message: string, error: unknown) => void;
}

function resolveAsrtPackageRoot(): string {
  if (process.platform !== "win32") throw new Error("Windows runtime package resolution requires Windows");
  const require = createRequire(import.meta.url);
  return dirname(require.resolve("@anthropic-ai/sandbox-runtime/package.json"));
}

// Resolve the ASRT module namespace + the EXPLICIT srt-win spawn descriptor in one spot. ASRT 0.0.67 removed implicit vendored resolution and 0.0.73 still has none, so every srt-win-backed helper (status/install/verify) needs this descriptor built from the srt-win path SoT (getVendoredSrtWinExePath in asrt-sandbox.ts).
async function loadSrtWin(runtime?: typeof import("@anthropic-ai/sandbox-runtime")): Promise<{
  mod: typeof import("@anthropic-ai/sandbox-runtime");
  srtWin: SrtWinSpawn;
}> {
  if (process.platform !== "win32") throw new Error("The Windows account runtime requires Windows");
  const mod = runtime ?? await import("@anthropic-ai/sandbox-runtime");
  const srtWin = mod.resolveSrtWin({ path: prepareSrtWinExecutable(getVendoredSrtWinExePath()) });
  return { mod, srtWin };
}

const runExecFile: ExecFileFn = (file, args, options, callback) =>
  execFile(file, [...args], options, (error) => callback(error));

const ACL_TARGET_ENV = "AVE_ASRT_ACL_TARGET";
const ICACLS_PATH_ENV = "AVE_ASRT_ICACLS_PATH";
const ELEVATED_ACL_SCRIPT = [
  `$target = [Environment]::GetEnvironmentVariable('${ACL_TARGET_ENV}', 'Process')`,
  `$icacls = [Environment]::GetEnvironmentVariable('${ICACLS_PATH_ENV}', 'Process')`,
  "if ([string]::IsNullOrWhiteSpace($target) -or [string]::IsNullOrWhiteSpace($icacls)) { exit 87 }",
  `$quotedTarget = '"' + $target + '"'`,
  "$arguments = @($quotedTarget, '/grant', 'sandbox-runtime-users:(OI)(CI)(RX)', '/T', '/C')",
  "try { $process = Start-Process -FilePath $icacls -ArgumentList $arguments -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ErrorAction Stop; exit $process.ExitCode } catch { Write-Error $_; exit 1 }",
].join("; ");
const ELEVATED_ACL_ENCODED_COMMAND = Buffer.from(ELEVATED_ACL_SCRIPT, "utf16le").toString(
  "base64",
);

function resolveAsrtWindowsAclTarget(
  packageRoot: string,
  pathExists: (path: string) => boolean,
): string {
  // Single-authority asar→asar.unpacked rewrite (hoisted to asrt-sandbox.ts).
  const target = rewriteAsarPathToUnpacked(packageRoot);
  if (!pathExists(target)) {
    throw new Error(`ASRT backend ACL target does not exist: ${target}`);
  }
  return target;
}

function isAccessDeniedError(error: Error): boolean {
  const details = error as Error & {
    readonly code?: number | string;
    readonly errno?: number | string;
  };
  return (
    details.code === 5 ||
    details.code === "5" ||
    details.code === "EACCES" ||
    details.code === "EPERM" ||
    details.errno === 5 ||
    details.errno === "5" ||
    details.errno === "EACCES" ||
    details.errno === "EPERM"
  );
}

function executeFile(
  exec: ExecFileFn,
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
): Promise<Error | null> {
  return new Promise((resolve) => {
    exec(file, args, options, resolve);
  });
}

// Mirror the installer's persistent group ACL grant for the runtime repair path. This is deliberately best-effort: a failed repair must not brick Settings or suppress the readiness result from the provision/verification steps.
export async function grantAsrtWindowsBackendAcl(
  dependencies: AsrtWindowsAclDependencies = {},
): Promise<void> {
  const exec = dependencies.execFile ?? runExecFile;
  const pathExists = dependencies.pathExists ?? existsSync;
  const resolvePackageRoot =
    dependencies.resolvePackageRoot ?? resolveAsrtPackageRoot;
  const environment = dependencies.systemRoot === undefined ? process.env : { SystemRoot: dependencies.systemRoot };
  const icaclsPath = win32SystemBinary("icacls", environment);
  const powershellPath = win32SystemBinary("WindowsPowerShell/v1.0/powershell", environment);
  const warn = dependencies.warn ?? console.warn;

  try {
    const packageRoot = resolveAsrtWindowsAclTarget(resolvePackageRoot(), pathExists);
    const icaclsArgs = [
      packageRoot,
      "/grant",
      "sandbox-runtime-users:(OI)(CI)(RX)",
      "/T",
      "/C",
    ];
    const error = await executeFile(exec, icaclsPath, icaclsArgs, { windowsHide: true });
    if (!error) return;

    if (!isAccessDeniedError(error)) {
      warn("[sandbox] ASRT backend ACL grant failed (non-fatal)", error);
      return;
    }

    const elevatedError = await executeFile(
      exec,
      powershellPath,
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        ELEVATED_ACL_ENCODED_COMMAND,
      ],
      {
        env: windowsPowerShellEnv({
          ...process.env,
          [ACL_TARGET_ENV]: packageRoot,
          [ICACLS_PATH_ENV]: icaclsPath,
        }),
        windowsHide: true,
      },
    );
    if (elevatedError) {
      warn("[sandbox] ASRT backend ACL elevated grant failed (non-fatal)", elevatedError);
    }
  } catch (error) {
    warn("[sandbox] ASRT backend ACL grant failed (non-fatal)", error);
  }
}

function hasUserProvisionSignal(user: AsrtWindowsSandboxUserStatusLike): boolean {
  return Boolean(
    user.provisioned ||
      user.sid ||
      user.groupExists ||
      user.inBuiltinUsers ||
      user.inSandboxGroup ||
      user.hiddenFromLogon ||
      user.credPresent,
  );
}

function normalizeAsrtWindowsUserState(
  user: AsrtWindowsSandboxUserStatusLike,
): WindowsUserState {
  if (!hasUserProvisionSignal(user)) return "absent";
  if (
    user.provisioned === true &&
    typeof user.sid === "string" &&
    user.sid.length > 0 &&
    user.groupExists === true &&
    user.inBuiltinUsers === true &&
    user.inSandboxGroup === true &&
    user.hiddenFromLogon === true &&
    user.credPresent === true
  ) {
    return "ready";
  }
  return "incomplete";
}

function normalizeAsrtWindowsWfpState(
  wfp: AsrtWindowsWfpStatusLike,
): WindowsWfpState {
  return wfp.state === "installed" || wfp.state === "cannot-read"
    ? wfp.state
    : "absent";
}

function isAsrtWindowsReady(
  userState: WindowsUserState,
  wfpState: WindowsWfpState,
): boolean {
  return userState === "ready" && wfpState === "installed";
}

// Read the stable WindowsSandboxError `.code` off a caught value without importing the class — keeps resolveAsrtWindowsReady pure and unit-testable with a plain throwing stub. Returns undefined for a non-ASRT error (no string `.code`).
function windowsSandboxErrorCode(error: unknown): string | undefined {
  const code = (error as { readonly code?: unknown } | null | undefined)?.code;
  return typeof code === "string" ? code : undefined;
}

async function resolveAsrtWindowsReady(
  userState: WindowsUserState,
  wfpState: WindowsWfpState,
  verifyWindowsWfpEgress: VerifyWindowsWfpEgressFn,
  srtWin?: SrtWinSpawn,
): Promise<boolean> {
  if (isAsrtWindowsReady(userState, wfpState)) return true;
  if (userState !== "ready" || wfpState !== "cannot-read") return false;

  // ASRT 0.0.80 reports `cannot-read` when BFE enumeration is admin-gated. The non-elevated readiness proof is behavioral WFP egress verification.
  try {
    await verifyWindowsWfpEgress({
      proxyPortRange: DEFAULT_WINDOWS_PROXY_PORT_RANGE,
      srtWin,
    });
    return true;
  } catch (error) {
    const code = windowsSandboxErrorCode(error);
    if (code === "wfp_fence_inactive") {
      // DEFINITIVE not-ready: srt-win proved DIRECT egress SUCCEEDED, so the WFP fence is absent — the sandbox is not actually fencing egress.
      return false;
    }
    // Any other failure (bind failed, unparseable, spawn error, timeout, …) means we could NOT prove the fence is active. Fail-closed (not ready), but surface the code as a diagnostic instead of swallowing it silently.
    console.warn(
      "[sandbox] ASRT Windows WFP egress verification did not confirm the fence " +
        `(code=${code ?? "unknown"}) — treating the sandbox as not ready`,
    );
    return false;
  }
}

export async function readAsrtWindowsStatus(): Promise<SandboxWindowsStatusInfo> {
  if (process.platform !== "win32") {
    return {
      applicable: false,
      userState: null,
      wfpState: null,
      ready: false,
      instructions: "",
    };
  }

  const { getAveHomePrivacyFailure } = await import("../shared/ave-home.js");
  const failure = getAveHomePrivacyFailure();
  const profileReadDenyWarnings = getWindowsProfileReadDenyWarnings();
  if (failure !== undefined) {
    return {
      applicable: true,
      userState: null,
      wfpState: null,
      ready: false,
      homePrivacyError: { path: failure.failedPath ?? failure.home, category: failure.category, extraPrincipals: failure.extraPrincipals },
      profileReadDenyWarnings,
      instructions: "",
    };
  }
  const mod = await import("@anthropic-ai/sandbox-runtime");
  let srtWin: SrtWinSpawn;
  try {
    ({ srtWin } = await loadSrtWin(mod));
  } catch (error) {
    if (!(error instanceof SrtWinIntegrityError) &&
        (!(error instanceof mod.WindowsSandboxError) || error.code !== "srt_win_not_found")) {
      throw error;
    }
    // Missing external helper/configuration is expected in proxy-only mode. Its absence says nothing about provisioned user/WFP state or MXC shells.
    return {
      applicable: true,
      userState: null,
      wfpState: null,
      ready: false,
      helperError: error instanceof SrtWinIntegrityError ? error.code : "srt-win-not-found",
      profileReadDenyWarnings,
      instructions: mod.windowsInstallInstructions(undefined),
    };
  }
  // ASRT 0.0.80: ONE `srt-win status` spawn returns BOTH the sandbox-user and WFP state (checkWindowsSandboxStatusAsync), non-blocking — replaces the two separate synchronous user + wfp probes.
  const { user, wfp } = await mod.checkWindowsSandboxStatusAsync({ srtWin });
  const userState = normalizeAsrtWindowsUserState(user);
  const wfpState = normalizeAsrtWindowsWfpState(wfp);
  const range = wfp.portRange;
  const wfpPortRange = wfpState === "installed" && Array.isArray(range) && range.length === 2
    && Number.isInteger(range[0]) && Number.isInteger(range[1]) && range[0] >= 1
    && range[1] <= 65_535 && range[0] <= range[1]
    ? [range[0], range[1]] as const : undefined;
  const ready = await resolveAsrtWindowsReady(
    userState,
    wfpState,
    mod.verifyWindowsWfpEgress,
    srtWin,
  );

  return {
    applicable: true,
    userState,
    wfpState,
    ...(wfpPortRange === undefined ? {} : { wfpPortRange }),
    ready,
    instructions: mod.windowsInstallInstructions(undefined),
    profileReadDenyWarnings,
  };
}
