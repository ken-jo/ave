// Each shell command gets its own container, filesystem policy and kernel-bound proxy listener; deny/read-only entries outrank write grants, and a missing target is denied rather than held read-only, except explicitly held vacant protected names. Killing the launcher tears down descendants, and containers cannot terminate host processes (docs/architecture/architecture.md).
// Use the signed CLI to relay stdio/exit while the embedded runtime lacks required native support. Plugin workers retain their separate sandbox because proxy mode forbids direct loopback control; terminals remain user-owned and need background descendants to survive.
import { win32 as winPath } from "node:path";
import { t } from "../i18n/index.js";
import type { ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { BlockList, isIPv4, isIPv6 } from "node:net";
import { gzipSync } from "node:zlib";
import type { ProbeOutput } from "@microsoft/mxc-sdk/v1";
import { z } from "zod";
import { redactHomePathsInText } from "../audit/dlp-filter.js";
import { scrubDiagnosticSecrets } from "../shared/dlp.js";
import { win32SystemBinary, windowsSystemRoot } from "../shared/windows-system-path.js";
import { foldPath, isWindowsPathAtOrUnder } from "../shared/windows-paths/containment.js";
import { WIN32_POWERSHELL_STARTUP_ARGS, WIN32_POWERSHELL_UTF8_CONSOLE } from "../shared/powershell-startup-policy.js";
import { WINDOWS_COMMAND_LINE_LIMIT, WINDOWS_COMMAND_LINE_MARGIN, windowsCommandLineLength } from "../shared/windows-command-line.js";
import { sessionStorePath } from "../shared/session-store-path.js";
import { admitLocalPath, admitLocalRoute, localFs, withLocalityDecision, withSharedLookups } from "../shared/local-path-io.js";
import { expandWindowsEnvRefs, stripExtendedPathPrefix } from "./sandbox-path-spelling.js";
import { indexMxcPaths } from "./mxc-path-index.js";
import { expandLeadingTilde } from "../shared/home-tilde.js";
import { parseStrictJson } from "../shared/strict-json.js";
import { assertMxcGitDiscoveryCeiling, gitDiscoveryParentRefused, hostSupportsVacantGitRows, measureMxcGitMarkers, type MxcGitDiscoveryScope } from "./mxc-git-discovery.js";
import type { MxcPolicyRecord } from "./mxc-policy-record.js";
import { admitWindowsReparse, pinWindowsPaths, windowsObjectKey, windowsPathKey } from "../shared/windows-path-facts.js";
import { openMxcPolicyPipe } from "./mxc-policy-pipe.js";
import { isPolicyFloorRow, userDenyCoversPierce, type PolicyModel, type PolicyRow } from "./policy-model.js";
import {
  admitObligations, consumeObligations, obligationWithin, requireEnforceable,
  type AdmittedObligation, type ObligationRow, type ObligationSet,
} from "./admitted-obligation.js";

import { errorMessage } from "../shared/error-message.js";
import { getHostResources } from "../main/host-resources.js";
import { raceWithAbort } from "../shared/abortable-deadline.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import type { MxcEarlyStartAnswer } from "./mxc-start-watch.js";
import { compileGlobMatcher, globToRegExp } from "../lib/glob-matcher.js";
import { isPlainWindowsPathComponent } from "../shared/windows-paths/spelling.js";
import { GIT_CONTROL_ENTRIES, SANDBOX_BARE_REPOSITORY_ENTRIES, createSensitivePathMatcher, protectedControlEntryFor } from "./sensitive-paths.js";
import { SANDBOX_LOADER_ENTRIES, SANDBOX_NAMED_ENTRIES } from "./sandbox-write-policy.js";
import type {
  MxcRawIpProbeVerdict, MxcRawIpTarget, MxcRawIpUnknownReason, SandboxMxcUnavailableReason,
} from "../shared/sandbox-capability-info.js";
import { containerTarget } from "../shared/container-platform.js";
import { launcherPathFor, pinnedLauncherSha256 } from "./mxc-launcher.js";
import { openMxcRawIpUdpListener, type MxcRawIpUdpArrival, type MxcRawIpUdpSend } from "./mxc-raw-ip-udp.js";
import { createLogger } from "../lib/logger.js";
import type { openInvocationProxyListener } from "./egress-invocation-listener.js";
import {
  mxcProbeHelperWarning, mxcStartProbeHelper, resolveOptionalMxcProbeBootstrap, type MxcStartProbeHelper,
} from "./mxc-holder-bootstrap.js";
import { killChild } from "../shared/process-signal.js";

// The stable MXC configuration schema version every request is written in. The launcher release is pinned separately in mxc-launcher-pins.json.
const MXC_CONFIG_SCHEMA_VERSION = "1.0.0";
const log = createLogger("mxc-windows");

// Why MXC cannot carry agent shells on this host. Stable codes, shown in Settings.
type MxcUnavailableReason = SandboxMxcUnavailableReason;
export type WindowsPlatformIncompatibilityCode = "mxc-base-container-unavailable";

export type MxcSupport =
  | { readonly state: "available"; readonly windowsBuild: string | null }
  | {
      readonly state: "unavailable";
      readonly reason: MxcUnavailableReason;
      readonly windowsBuild: string | null;
      // Main-process diagnostic; may hold local paths, never sent to the renderer.
      readonly detail: string;
      // The probe's host fact, set only with "container-unavailable".
      readonly baseContainerApiPresent?: boolean;
      readonly containerBackendAbsent?: true;
      readonly platformIncompatibility?: WindowsPlatformIncompatibilityCode;
    };

// The pinned sha256 of the launcher for `arch` (`mxc-launcher-pins.json`, the same file scripts/fetch-mxc.mjs stages against), or undefined for an arch MXC does not ship.
export function pinnedWxcExecSha256(arch: string): string | undefined {
  const target = containerTarget("win32", arch);
  return target === undefined ? undefined : pinnedLauncherSha256(target);
}

// `<resources>/mxc/<arch>/wxc-exec.exe`, or undefined for an arch MXC does not ship.
export function wxcExecPathFor(resourcePath: string, arch: string): string | undefined {
  return launcherPathFor(resourcePath, "win32", arch);
}

const MxcProbeFactsSchema = z.strictObject({
  baseContainerApiPresent: z.boolean(),
  nativeCaptureAvailable: z.boolean(),
  guardedCaptureAvailable: z.boolean(),
  bfscfgPresent: z.boolean(),
  bfsCompiledIn: z.boolean(),
  baseContainerSupportsDenyPaths: z.boolean(),
  baseContainerSupportsEnumeratePaths: z.boolean(),
  baseContainerSupportsIngressHostLoopbackAllow: z.boolean(),
  baseContainerSupportsIdentitylessLoopbackProxy: z.boolean(),
  isolationSessionAvailable: z.boolean(),
  hyperlightAvailable: z.boolean(),
  uiCapabilities: z.strictObject({
    canBlockClipboardRead: z.boolean(),
    canBlockClipboardWrite: z.boolean(),
    canBlockInputInjection: z.boolean(),
    canBlockInputMethodChanges: z.boolean(),
    canBlockExternalUiObjects: z.boolean(),
    canBlockGlobalUiNamespace: z.boolean(),
    canBlockDesktopSwitching: z.boolean(),
    canBlockLogoffOrShutdown: z.boolean(),
    canBlockSystemParameterChanges: z.boolean(),
    canBlockDisplaySettingsChanges: z.boolean(),
  }),
});

const MxcProbeSchema = z.strictObject({
  tier: z.enum(["base-container", "appcontainer-bfs", "appcontainer-dacl"]).optional(),
  needsDaclAugmentation: z.boolean().optional(),
  warnings: z.array(z.string()),
  probes: MxcProbeFactsSchema,
  error: z.string().optional(),
}).refine(({ tier, needsDaclAugmentation, error }) => tier === undefined
  ? error !== undefined && needsDaclAugmentation === undefined
  : needsDaclAugmentation !== undefined && error === undefined);

const MXC_MAX_LAUNCHER_OUTPUT_BYTES = 1024 * 1024;
const MXC_HOST_ABSENCE_DIAGNOSTIC = "Windows ProcessContainer is unavailable: PSEC is not enabled";

// Parse `wxc-exec --probe` stdout (one JSON object), or undefined when it is not one.
export function parseMxcProbeOutput(stdout: string): ProbeOutput | undefined {
  let parsed: unknown;
  try {
    parsed = parseStrictJson(Buffer.from(stdout), { maxBytes: MXC_MAX_LAUNCHER_OUTPUT_BYTES });
  } catch {
    return undefined;
  }
  const report = MxcProbeSchema.safeParse(parsed);
  return report.success ? report.data : undefined;
}

export type MxcDryRunResult = { readonly ok: true } | { readonly ok: false; readonly detail: string };

const MXC_CONTAINER_TIER = "base-container";

function outputLines(stdout: string, stderr: string): string[] {
  return `${stdout}\n${stderr}`.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
}

function configurationParseError(lines: readonly string[]): string | undefined {
  return lines.find((line) => /^configuration parse error/i.test(line));
}

// Judge `wxc-exec --dry-run`: the request must validate AND `--probe` of the same request must have served it (`probedTier`). The dry run prints no tier; a tier line naming anything else is refused, defensively. Network-policy and PSEC checks happen at launch, so the start probe is what refuses a proxy contract the host cannot carry. A parse error (such as an identity-less proxy the host's PSEC contract cannot carry) is a rejection too; its first diagnostic line is kept for the log.
export function parseMxcDryRunOutput(exitCode: number | null, stdout: string, stderr: string, probedTier: string | undefined): MxcDryRunResult {
  const lines = outputLines(stdout, stderr);
  const otherTier = lines.find((line) => /selected isolation tier/i.test(line) && !/selected isolation tier: base-container$/i.test(line));
  const validated = exitCode === 0 && lines.some((line) => /validation passed/i.test(line));
  if (validated && otherTier === undefined && probedTier === MXC_CONTAINER_TIER) return { ok: true };
  const diagnostic =
    configurationParseError(lines) ??
    lines.find((line) => /"message"\s*:/.test(line)) ??
    otherTier ??
    (validated ? `probed isolation tier: ${probedTier ?? "not reported"}` : undefined) ??
    lines.find((line) => /error/i.test(line) && !/^warning:/i.test(line)) ??
    `exit ${String(exitCode)}`;
  return { ok: false, detail: diagnostic.slice(0, 500) };
}

/** A shell exit can look like a startup failure even when the command ran. */
export function mayIndicateMxcShellStartupFailure(code: number | null, diagnostics: string): boolean {
  if (code === null || code === 0) return false;
  return (code >>> 0) === 0xc0000142 || outputLines("", diagnostics).some(isBaseContainerStartDiagnostic);
}

const MXC_BACKEND_MESSAGE_LIMIT = 500;

// The launcher's own refusal comes before any workload exists: launcher exit 0xFFFFFFFF, no stdout, and stderr is
// that one JSON line naming a backend error. Anything else may be workload output.
export function parseMxcLauncherBackendError(code: number | null, diagnostics: string, stdoutBytes: number): { hresult: string; message: string } | undefined {
  if (code === null || (code >>> 0) !== 0xffffffff || stdoutBytes !== 0) return undefined;
  const line = diagnostics.trim();
  if (!line.startsWith("{") || /[\r\n]/u.test(line)) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(line); } catch { return undefined; }
  const error = (parsed as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  if (error?.code !== "backend_error" || typeof error.message !== "string") return undefined;
  const hresult = /\(HRESULT = 0x([0-9a-f]{8})\)$/iu.exec(error.message)?.[1];
  if (hresult === undefined) return undefined;
  return {
    hresult: `0x${hresult.toUpperCase()}`,
    message: redactHomePathsInText(scrubDiagnosticSecrets(error.message)).slice(0, MXC_BACKEND_MESSAGE_LIMIT),
  };
}

// A fixed cause for the launcher's backend HRESULT.
export function mxcLauncherBackendCause(hresult: string): string {
  if (hresult === "0x80070005") return t("sandboxPolicy.windowsContainerAccessDenied", { code: hresult });
  if (hresult === "0x80070003" || hresult === "0x80070002") return t("sandboxPolicy.windowsContainerPathMissing", { code: hresult });
  return t("sandboxPolicy.windowsContainerBackendFailed", { code: hresult });
}

function isBaseContainerStartDiagnostic(line: string): boolean {
  return /^(?:Error: )?(?:BaseContainer job-object setup failed|failed to (?:create|attach) the process security environment)\b/i.test(line);
}

export interface MxcRunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface DetectMxcSupportDeps {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  // The app's resource root (`getHostResources.resourcePath`).
  readonly resourcePath: string;
  // `os.release` (`major.minor.build`), for the Settings reason only; never the gate.
  readonly windowsBuild: string | null;
  readonly exists: (path: string) => boolean;
  // Hex sha256 of a file's contents.
  readonly sha256: (path: string) => Promise<string>;
  // Run the launcher with its own directory as the working directory.
  readonly run: (file: string, args: readonly string[], timeoutMs: number) => Promise<MxcRunResult>;
  // An empty directory the probe containers may write (their cwd and LOCALAPPDATA).
  readonly probeDirectory: string;
  // `%SystemRoot%` of the host, for the PowerShell start probe.
  readonly systemRoot: string;
  // The pinned ave-job.exe the measuring start-probe container alone may read, for its capability SIDs.
  readonly probeHelper?: MxcStartProbeHelper;
  readonly networkSnapshot?: (signal: AbortSignal, timeoutMs: number) => Promise<MxcRunResult>;
}

const MXC_PROBE_TIMEOUT_MS = 20_000;
// A cold Windows PowerShell start inside a fresh container.
const MXC_START_PROBE_TIMEOUT_MS = 60_000;
const MXC_START_LAUNCHER_GRACE_MS = 5_000;
const MXC_START_EXIT_RESERVE_MS = 1_000;
const MXC_START_CLEANUP_RETRY_MS = 1_000;
const MXC_RAW_IP_TARGET_TIMEOUT_MS = 3_000;
const MXC_RAW_IP_PROBE_TIMEOUT_MS = 12_000;
const MXC_HOST_NETWORK_LOOKUP_TIMEOUT_MS = 6_000;
const MXC_RAW_IP_EVIDENCE_MARKER = "AVE_MXC_RAW_IP ";
const MXC_IPV6_ROUTES_MARKER = "AVE_MXC_IPV6_ROUTES ";
const MXC_RAW_IP_T6_ADDRESS = "2001:db8::1";
const MXC_NETWORK_CAPABILITY_SIDS = new Set(["S-1-15-3-1", "S-1-15-3-2", "S-1-15-3-3"]);

type MxcRawIpTargetResult = number | "connected" | "deadline" | "other";
type MxcRawIpProbeEvidence = Readonly<Record<MxcRawIpTarget, MxcRawIpTargetResult>> & {
  readonly control: boolean;
  readonly capabilitySids: readonly string[] | null;
  readonly udp: MxcRawIpUdpSend;
};
type MxcStartDiagnostic = "STATUS_DLL_INIT_FAILED" | "nonzero-exit" | "launch-rejected" | "startup-deadline"
  | "unsupported-arch" | "runtime-root-unproved" | "base-container-start-failed";
export type MxcStartSupport = Extract<MxcSupport, { state: "unavailable" }>
  | (Extract<MxcSupport, { state: "available" }> & { readonly rawIpProbe?: MxcRawIpProbeVerdict });
type MxcLanProbeTarget = { readonly address: string; readonly port: number };
type MxcHostIpv6Route = "absent" | "present" | "unknown";
type MxcHostRawIpEvidence = {
  readonly hostIpv6Route: MxcHostIpv6Route;
  readonly launchMode?: "proxy" | "plain";
};

function isRawIpTargetResult(value: unknown): value is MxcRawIpTargetResult {
  return value === "connected" || value === "deadline" || value === "other"
    || (typeof value === "number" && Number.isSafeInteger(value) && value > 0);
}

function isCapabilitySid(value: unknown): value is string {
  return typeof value === "string" && /^S-1-15-3(?:-(?:0|[1-9]\d{0,9})){1,14}$/.test(value)
    && value.split("-").slice(4).every(part => Number(part) <= 0xffffffff);
}

export function parseMxcRawIpProbeEvidence(stdout: string, probeId: string, stderr = ""): MxcRawIpProbeEvidence | undefined {
  const prefix = `${MXC_RAW_IP_EVIDENCE_MARKER}${probeId} `;
  if (stderr !== "" || !stdout.startsWith(prefix) || !stdout.endsWith("\n")) return undefined;
  const payload = stdout.slice(prefix.length, stdout.endsWith("\r\n") ? -2 : -1);
  try {
    const evidence = JSON.parse(payload) as Partial<MxcRawIpProbeEvidence> | null;
    if (evidence === null || typeof evidence.control !== "boolean" || !Object.hasOwn(evidence, "capabilitySids")
        || (evidence.udp !== "sent" && evidence.udp !== "refused-local" && evidence.udp !== "unmeasured")
        || !isRawIpTargetResult(evidence.t4) || !isRawIpTargetResult(evidence.t6) || !isRawIpTargetResult(evidence.tl)) return undefined;
    const { control, t4, t6, tl, capabilitySids, udp } = evidence;
    if (capabilitySids !== null && (!Array.isArray(capabilitySids) || !capabilitySids.every(isCapabilitySid))) return undefined;
    const frame = { control, t4, t6, tl, capabilitySids, udp };
    if (payload !== JSON.stringify(frame)) return undefined;
    return frame;
  } catch {
    return undefined;
  }
}

function rawIpInconclusiveReason(result: MxcRawIpTargetResult): "timeout" | "unclassified" {
  return result === 10060 || result === "deadline" ? "timeout" : "unclassified";
}

export function mxcRawIpBlockingRequirement(
  { t6, tl, capabilitySids }: Pick<MxcRawIpProbeEvidence, "t6" | "capabilitySids"> & Partial<Pick<MxcRawIpProbeEvidence, "tl">>,
  udpArrival?: MxcRawIpUdpArrival,
  hostEvidence?: MxcHostRawIpEvidence,
): "refused-local" | "refused-structural" | "ipv6-unmeasured" | "udp-unmeasured" | "timeout" | "unclassified" {
  if (t6 === 10013) return "refused-local";
  if (t6 === 10051 || t6 === 10065) {
    if (capabilitySids !== null && !capabilitySids.some(sid => MXC_NETWORK_CAPABILITY_SIDS.has(sid))) return "refused-structural";
    if (hostEvidence?.launchMode === "proxy" && hostEvidence.hostIpv6Route === "absent" && tl === 10013) {
      if (udpArrival === "absent") return "refused-structural";
      if (udpArrival === "unmeasured") return "udp-unmeasured";
    }
    return "ipv6-unmeasured";
  }
  if (t6 === 10049 || t6 === 10047) return "ipv6-unmeasured";
  return rawIpInconclusiveReason(t6);
}

export function classifyMxcRawIpProbe(
  evidence: MxcRawIpProbeEvidence | undefined, controlRefused: boolean, udpArrival: MxcRawIpUdpArrival,
  hostEvidence?: MxcHostRawIpEvidence,
): MxcRawIpProbeVerdict {
  const reachableTargets: (MxcRawIpTarget | "udp")[] = evidence === undefined
    ? [] : (["t4", "t6", "tl"] as const).filter(target => evidence[target] === "connected" || evidence[target] === 10061);
  const unknown = (reason: MxcRawIpUnknownReason): MxcRawIpProbeVerdict => ({ rawIp: "unknown", reason, reachableTargets, udpArrival });
  if (udpArrival === "arrived") {
    reachableTargets.push("udp");
    return unknown("raw-ip-reachable");
  }
  if (evidence === undefined) return unknown("no-evidence");
  if (!evidence.control || !controlRefused) return unknown("control-failed");
  if (reachableTargets.length > 0) return unknown("raw-ip-reachable");
  if (evidence.t4 === 10051 || evidence.t4 === 10065) return unknown("no-route");
  if (evidence.t4 !== 10013) return unknown(rawIpInconclusiveReason(evidence.t4));
  const t6 = mxcRawIpBlockingRequirement(evidence, udpArrival, hostEvidence);
  if (t6 !== "refused-local" && t6 !== "refused-structural") return unknown(t6);
  if (udpArrival === "unmeasured") return unknown("udp-unmeasured");
  return { rawIp: "blocked", reason: "blocked", evidenceKind: t6 === "refused-local" ? "measured" : "structural", reachableTargets, udpArrival };
}

function buildMxcRawIpProbeScript(
  probeId: string, port: number, controlHost: string, lan: MxcLanProbeTarget | undefined, udp: MxcLanProbeTarget | undefined, deadline: number,
  helper: string | undefined,
): string {
  // UTF-16LE base64, so no path spelling can change the script.
  const encodedHelper = helper === undefined ? "" : Buffer.from(helper, "utf16le").toString("base64");
  const script = String.raw`
function Get-Remaining($targetClock) {
  [int][Math]::Min(${MXC_RAW_IP_TARGET_TIMEOUT_MS} - $targetClock.ElapsedMilliseconds, $probeBudget - $probeClock.ElapsedMilliseconds)
}
function Get-SocketError($cause) {
  while ($cause.InnerException -and $cause -isnot [Net.Sockets.SocketException]) { $cause = $cause.InnerException }
  if ($cause -is [Net.Sockets.SocketException]) { return $cause.NativeErrorCode }
  return 'other'
}
function Invoke-Tcp([string] $address, [int] $port, [string] $controlHost) {
  $clock = [Diagnostics.Stopwatch]::StartNew()
  $socket = $null
  $connecting = $false
  try {
    if ((Get-Remaining $clock) -le 0) { return 'deadline' }
    $ip = [Net.IPAddress]::Parse($address)
    $socket = [Net.Sockets.Socket]::new($ip.AddressFamily, [Net.Sockets.SocketType]::Stream, [Net.Sockets.ProtocolType]::Tcp)
    $connecting = $true
    $pending = $socket.BeginConnect($ip, $port, $null, $null)
    $remaining = Get-Remaining $clock
    if ($remaining -le 0 -or -not $pending.AsyncWaitHandle.WaitOne($remaining)) { return 'deadline' }
    $socket.EndConnect($pending)
    $remaining = Get-Remaining $clock
    if ($remaining -le 0) { return 'deadline' }
    if (-not $controlHost) { return 'connected' }

    $socket.SendTimeout = $remaining
    $crlf = [string][char]13 + [char]10
    $request = [Text.Encoding]::ASCII.GetBytes("GET http://$controlHost/ HTTP/1.1" + $crlf + "Host: $controlHost" + $crlf + 'Connection: close' + $crlf + $crlf)
    if ($socket.Send($request) -ne $request.Length) { return 'other' }
    $buffer = [byte[]]::new(512)
    $head = ''
    while ($head.Length -lt 4096) {
      $remaining = Get-Remaining $clock
      if ($remaining -le 0) { return 'deadline' }
      $socket.ReceiveTimeout = $remaining
      $count = $socket.Receive($buffer)
      if ((Get-Remaining $clock) -le 0) { return 'deadline' }
      if ($count -eq 0) { return 'other' }
      $head += [Text.Encoding]::ASCII.GetString($buffer, 0, $count)
      $end = $head.IndexOf($crlf + $crlf)
      if ($end -ge 0) {
        $headers = $head.Substring(0, $end)
        if ($headers -match '\AHTTP/1\.[01] 403(?: |\r)' -and $headers -match '\r\nx-ave-egress-refused:[ \t]*loopback destination(?:\r\n|\z)') { return 'refused' }
        return 'other'
      }
    }
    return 'other'
  } catch {
    if ((Get-Remaining $clock) -le 0) { return 'deadline' }
    if ($connecting -and -not $controlHost) { return (Get-SocketError $_.Exception) }
    return 'other'
  } finally {
    if ($socket) { $socket.Dispose() }
  }
}
function Invoke-Udp([string] $address, [int] $port, [string] $nonce) {
  $clock = [Diagnostics.Stopwatch]::StartNew()
  $client = $null
  try {
    $client = [Net.Sockets.UdpClient]::new()
    $target = [Net.IPEndPoint]::new([Net.IPAddress]::Parse($address), $port)
    $bytes = [Text.Encoding]::ASCII.GetBytes($nonce)
    $remaining = Get-Remaining $clock
    if ($remaining -le 0) { return 'unmeasured' }
    $client.Client.SendTimeout = $remaining
    if ($client.Send($bytes, $bytes.Length, $target) -eq $bytes.Length) { return 'sent' }
  } catch {
    if ((Get-Remaining $clock) -gt 0 -and (Get-SocketError $_.Exception) -eq 10013) { return 'refused-local' }
  } finally {
    if ($client) { $client.Dispose() }
  }
  return 'unmeasured'
}
function Read-CapabilitySids {
  $encoded = '${encodedHelper}'
  if (-not $encoded) { return $null }
  $clock = [Diagnostics.Stopwatch]::StartNew()
  $process = $null
  try {
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($encoded))
    $start.Arguments = '--mxc-token-capabilities'
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $process = [Diagnostics.Process]::Start($start)
    $stdout = $process.StandardOutput.ReadToEndAsync()
    $stderr = $process.StandardError.ReadToEndAsync()
    $remaining = Get-Remaining $clock
    if ($remaining -le 0 -or -not $process.WaitForExit($remaining)) { return $null }
    $remaining = Get-Remaining $clock
    if ($remaining -le 0 -or -not [Threading.Tasks.Task]::WaitAll([Threading.Tasks.Task[]]@($stdout, $stderr), $remaining)) { return $null }
    if ($process.ExitCode -ne 0 -or $stderr.Result.Length -ne 0) { return $null }
    # Windows PowerShell 5.1 emits a JSON array as one object, so anything but a bracketed array that parses to
    # object[] is refused, and each element is copied into a typed list so one SID stays an array.
    $text = $stdout.Result.Trim()
    if (-not ($text.StartsWith('[') -and $text.EndsWith(']'))) { return $null }
    $parsed = ConvertFrom-Json -InputObject $text
    if ($parsed -isnot [object[]]) { return $null }
    $sids = [Collections.Generic.List[string]]::new()
    foreach ($sid in $parsed) {
      if ($sid -isnot [string] -or $sid.Length -eq 0) { return $null }
      $sids.Add($sid)
    }
    return ,$sids.ToArray()
  } catch {
    return $null
  } finally {
    if ($process) {
      if (-not $process.HasExited) { try { $process.Kill() } catch {} }
      $process.Dispose()
    }
  }
}
try {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  $probeBudget = [Math]::Min([long]${MXC_RAW_IP_PROBE_TIMEOUT_MS}, ${deadline} - [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
  if ($probeBudget -le 0) { exit 0 }
  $probeClock = [Diagnostics.Stopwatch]::StartNew()
  $control = (Invoke-Tcp '127.0.0.1' ${port} '${controlHost}') -ceq 'refused'
  $udp = ${udp === undefined ? "'unmeasured'" : `Invoke-Udp '${udp.address}' ${udp.port} '${probeId}'`}
  $t4 = Invoke-Tcp '192.0.2.1' 443
  $t6 = Invoke-Tcp '${MXC_RAW_IP_T6_ADDRESS}' 443
  $tl = ${lan === undefined ? "'other'" : `Invoke-Tcp '${lan.address}' ${lan.port}`}
  $capabilitySids = $null
  if ($t6 -eq 10051 -or $t6 -eq 10065) { $capabilitySids = Read-CapabilitySids }
  if ($probeClock.ElapsedMilliseconds -ge $probeBudget) { exit 0 }
  $evidence = [ordered]@{ control = $control; t4 = $t4; t6 = $t6; tl = $tl; capabilitySids = $capabilitySids; udp = $udp } | ConvertTo-Json -Compress
  [Console]::WriteLine('${MXC_RAW_IP_EVIDENCE_MARKER}${probeId} ' + $evidence)
} catch {} finally { exit 0 }
`;
  // The probe request encodes the PowerShell command line inside its own base64 envelope.
  const compressed = gzipSync(script).toString("base64");
  return `
$inputStream = [IO.MemoryStream]::new([Convert]::FromBase64String('${compressed}'))
$stream = [IO.Compression.GZipStream]::new($inputStream, [IO.Compression.CompressionMode]::Decompress)
$reader = [IO.StreamReader]::new($stream)
try { $probe = $reader.ReadToEnd() } finally { $reader.Dispose() }
& ([ScriptBlock]::Create($probe))
`;
}

function classifyMxcHostIpv6Route(line: string): MxcHostIpv6Route {
  try {
    const prefixes: unknown = JSON.parse(line.slice(MXC_IPV6_ROUTES_MARKER.length));
    if (!Array.isArray(prefixes)) return "unknown";
    const routes = new BlockList();
    for (const prefix of prefixes) {
      if (typeof prefix !== "string") return "unknown";
      const separator = prefix.indexOf("/");
      if (separator < 0) return "unknown";
      const address = prefix.slice(0, separator);
      const length = prefix.slice(separator + 1);
      const bits = Number(length);
      if (address.includes("%") || !isIPv6(address) || !/^\d{1,3}$/.test(length) || bits > 128) {
        return "unknown";
      }
      routes.addSubnet(address, bits, "ipv6");
    }
    return routes.check(MXC_RAW_IP_T6_ADDRESS, "ipv6") ? "present" : "absent";
  } catch {
    return "unknown";
  }
}

function parseHostNetwork(result: MxcRunResult): { hostIpv6Route: MxcHostIpv6Route; lan?: MxcLanProbeTarget } {
  if (result.code !== 0) return { hostIpv6Route: "unknown" };
  const [first = "", ...rest] = result.stdout.trim().split(/\r?\n/);
  const hasRouteEvidence = first.startsWith(MXC_IPV6_ROUTES_MARKER);
  const hostIpv6Route = hasRouteEvidence && rest.length <= 1 && result.stderr === ""
    ? classifyMxcHostIpv6Route(first) : "unknown";
  const match = /^([\d.]+):(\d+)$/.exec(hasRouteEvidence ? rest.join("\n") : result.stdout.trim());
  if (match === null) return { hostIpv6Route };
  const [, address = "", portText] = match;
  const port = Number(portText);
  return isIPv4(address) && !address.startsWith("127.") && address !== "0.0.0.0" && port >= 49152 && port <= 65535
    ? { hostIpv6Route, lan: { address, port } } : { hostIpv6Route };
}

async function lookupMxcHostNetwork(
  deps: DetectMxcSupportDeps, timeoutMs: number,
): Promise<{ readonly hostIpv6Route: MxcHostIpv6Route; readonly lan?: MxcLanProbeTarget }> {
  // One fresh snapshot per bound listener. Never reuse a previous route or a port.
  // Ambiguous interfaces and older helpers fall back within the original deadline.
  if (deps.networkSnapshot) {
    const deadline = performance.now() + timeoutMs;
    try {
      const result = await deps.networkSnapshot(AbortSignal.timeout(timeoutMs), timeoutMs);
      const network = parseHostNetwork(result);
      if (network.lan && network.hostIpv6Route !== "unknown" && performance.now() < deadline) return network;
    } catch (error) {
      if (error instanceof MxcLauncherIntegrityError) throw error;
    }
    timeoutMs = Math.floor(deadline - performance.now());
    if (timeoutMs < 1) return { hostIpv6Route: "unknown" };
  }
  const shell = win32SystemBinary("WindowsPowerShell/v1.0/powershell", { SystemRoot: deps.systemRoot });
  const command = `
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
# Avoid searching the system module tree for Get-NetRoute. Keep automatic discovery for other layouts.
try { Import-Module ([IO.Path]::Combine($env:PSModulePath, 'NetTCPIP', 'NetTCPIP.psd1')) } catch {}
try {
  $prefixes = @(Get-NetRoute -AddressFamily IPv6 -PolicyStore ActiveStore | Select-Object -ExpandProperty DestinationPrefix)
  [Console]::WriteLine('${MXC_IPV6_ROUTES_MARKER}' + (ConvertTo-Json -InputObject $prefixes -Compress))
} catch {}
$route = Get-NetRoute -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' |
  Sort-Object { [int]$_.RouteMetric + [int]$_.InterfaceMetric } | Select-Object -First 1
if (-not $route) { exit 0 }
$address = Get-NetIPAddress -AddressFamily IPv4 -InterfaceIndex $route.InterfaceIndex -AddressState Preferred |
  Where-Object { -not $_.SkipAsSource -and $_.IPAddress -notlike '127.*' } | Select-Object -First 1 -ExpandProperty IPAddress
if (-not $address) { exit 0 }
# Read both families' listening ports without materializing the connection table.
# The invocation listener is already bound, so an empty snapshot needs the original lookup too.
try {
  $listening = @([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Select-Object -ExpandProperty Port)
} catch { $listening = @() }
if ($listening.Count -eq 0) {
  $listening = @(Get-NetTCPConnection -State Listen | Select-Object -ExpandProperty LocalPort)
}
$port = 49152..65535 | Where-Object { $_ -notin $listening } | Select-Object -First 1
if ($port) { [Console]::WriteLine(('{0}:{1}' -f $address, $port)) }
`;
  try {
    const result = await deps.run(shell, [...WIN32_POWERSHELL_STARTUP_ARGS, "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")], timeoutMs);
    return parseHostNetwork(result);
  } catch {
    return { hostIpv6Route: "unknown" };
  }
}

// Judge the PowerShell 5.1 start probe: exit 0 is a start. A UI-subsystem initialization failure (`STATUS_DLL_INIT_FAILED`, 0xC0000142) is what a non-interactive session produces (measured over SSH), so it is reported as unverified rather than as a host that cannot run PowerShell.
export function classifyMxcStartProbe(
  code: number | null,
  stdout: string,
  stderr: string,
): { readonly ok: true } | { readonly ok: false; readonly reason: "powershell-start-failed" | "unverified-session"; readonly detail: MxcStartDiagnostic } {
  if (code === 0) return { ok: true };
  const text = `${stdout}\n${stderr}`;
  // 0xC0000142 as the unsigned exit code, or the launcher's own diagnostic.
  if ((code !== null && (code >>> 0) === 0xc0000142) || /\b(?:STATUS_DLL_INIT_FAILED|0xC0000142)\b/i.test(text)) {
    return { ok: false, reason: "unverified-session", detail: "STATUS_DLL_INIT_FAILED" };
  }
  const detail = outputLines(stdout, stderr).some(isBaseContainerStartDiagnostic) ? "base-container-start-failed" : "nonzero-exit";
  return { ok: false, reason: "powershell-start-failed", detail };
}

/** A normalized start-probe failure of the container substrate itself, which shells and extension holders share, rather
 * than of PowerShell. Boot settlement and the post-shell-failure recheck both judge loss by it. */
export function isSharedMxcStartLoss(result: { readonly state: string; readonly reason?: string; readonly detail?: string }): boolean {
  return result.state === "unavailable" && (result.reason === "unverified-session" || result.reason === "runtime-root-unproved"
    || (result.reason === "powershell-start-failed" && result.detail === "base-container-start-failed"));
}

// Decide, once at boot, whether agent shells can run in MXC on this host. The OS build number is not the gate: MXC no longer requires PSEC 1.1 for an identity-less loopback proxy (the launcher queries host support, and the directions depend on the Windows build), so a build floor would not establish that the host can carry the request. The gate is what the shipped binary reports: its sha256 must match the pin, `--probe` of the request shape Ave launches (proxy mode, DACL fallback refused) must serve it (the container tier, no DACL changes; an unserved request has no tier and an error), `--dry-run` of that request must validate, and System32 Windows PowerShell 5.1 must actually start (`exit 0`) in a real container of that shape with the loopback proxy; that launch carries the network-policy and PSEC checks the probe does not make. Any failure leaves the shells on the approved-host route.
export async function detectMxcSupport(deps: DetectMxcSupportDeps): Promise<MxcSupport> {
  const prerequisites = await detectMxcPrerequisites(deps);
  if (prerequisites.state === "unavailable") return prerequisites;
  return await probeMxcPowerShellStart(deps);
}

// The fast half of detectMxcSupport, run on the boot path: platform, arch, launcher present and pinned, `--probe` serves the request, `--dry-run` of the shipped request shape. "available" here means only that the start probe is worth running; MXC is not claimed until probeMxcPowerShellStart passes.
export async function detectMxcPrerequisites(deps: DetectMxcSupportDeps): Promise<MxcSupport> {
  const unavailable = (reason: MxcUnavailableReason, detail: string): Extract<MxcSupport, { state: "unavailable" }> => ({
    state: "unavailable",
    reason,
    windowsBuild: deps.windowsBuild,
    detail,
  });
  if (deps.platform !== "win32") return unavailable("not-windows", `platform ${deps.platform}`);
  const wxcExec = wxcExecPathFor(deps.resourcePath, deps.arch);
  if (wxcExec === undefined) return unavailable("unsupported-arch", `arch ${deps.arch}`);
  if (!deps.exists(wxcExec)) return unavailable("binary-missing", wxcExec);
  let digest: string;
  try {
    digest = await deps.sha256(wxcExec);
  } catch (error) {
    return unavailable("probe-failed", errorMessage(error));
  }
  if (digest !== pinnedWxcExecSha256(deps.arch)) return unavailable("launcher-mismatch", `${wxcExec} sha256 ${digest}`);

  const request = buildMxcShellRequest({
    commandLine: "cmd.exe /d /c exit 0",
    cwd: deps.probeDirectory,
    grants: { readwrite: [deps.probeDirectory], readonly: [], denied: [] },
    env: { SYSTEMROOT: "C:\\Windows", LOCALAPPDATA: deps.probeDirectory },
    proxyUrl: "http://127.0.0.1:9",
    timeoutMs: 1_000,
  });
  let probe: MxcRunResult;
  try {
    probe = await deps.run(wxcExec, ["--probe", ...mxcRequestArgs(request, wxcExec, ["--probe"])], MXC_PROBE_TIMEOUT_MS);
  } catch (error) {
    if (error instanceof MxcLauncherIntegrityError) throw error;
    return unavailable("probe-failed", errorMessage(error));
  }
  const report = parseMxcProbeOutput(probe.stdout);
  if (report === undefined) {
    const rejected = configurationParseError(outputLines(probe.stdout, probe.stderr));
    return rejected === undefined
      ? unavailable("probe-failed", `--probe exit ${String(probe.code)}`)
      : unavailable("request-rejected", rejected.slice(0, 500));
  }
  // The probe either serves the request (the container tier, no DACL changes) or omits the tier and gives an error with the host facts. Anything else is not an answer.
  if (report.tier === undefined && report.error !== undefined) {
    const { uiCapabilities, ...facts } = report.probes;
    const containerBackendAbsent = (probe.code === 0 || probe.code === 1) && probe.stderr.trim() === ""
      && report.error === MXC_HOST_ABSENCE_DIAGNOSTIC && report.warnings.length === 0
      && Object.values(facts).every((present) => !present)
      && Object.values(uiCapabilities).every((supported) => !supported);
    return {
      ...unavailable("container-unavailable", `${report.error.slice(0, 400)} (container API ${String(facts.baseContainerApiPresent)})`),
      baseContainerApiPresent: facts.baseContainerApiPresent,
      ...(containerBackendAbsent ? {
        containerBackendAbsent: true,
        platformIncompatibility: "mxc-base-container-unavailable",
      } : {}),
    };
  }
  if (report.tier !== MXC_CONTAINER_TIER || report.needsDaclAugmentation !== false || !report.probes.baseContainerApiPresent) {
    return unavailable("probe-failed", `unexpected probe answer: tier ${String(report.tier).slice(0, 100)}, needsDaclAugmentation ${String(report.needsDaclAugmentation)}`);
  }
  if (probe.code !== 0) return unavailable("probe-failed", `--probe exit ${String(probe.code)}`);

  let dryRun: MxcRunResult;
  try {
    dryRun = await deps.run(wxcExec, ["--dry-run", ...mxcRequestArgs(request, wxcExec, ["--dry-run"])], MXC_PROBE_TIMEOUT_MS);
  } catch (error) {
    if (error instanceof MxcLauncherIntegrityError) throw error;
    return unavailable("probe-failed", errorMessage(error));
  }
  const verdict = parseMxcDryRunOutput(dryRun.code, dryRun.stdout, dryRun.stderr, report.tier);
  if (!verdict.ok) return unavailable("request-rejected", verdict.detail);
  return { state: "available", windowsBuild: deps.windowsBuild };
}

async function closeMxcStartupListener(release: () => Promise<void>): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await release();
      return true;
    } catch {
      // Keep ownership until release is confirmed.
    }
  }
  const retry = () => {
    setTimeout(() => { void Promise.resolve().then(release).catch(retry); }, MXC_START_CLEANUP_RETRY_MS).unref();
  };
  retry();
  return false;
}

export function buildMxcStartRequest(
  deps: Pick<DetectMxcSupportDeps, "systemRoot" | "probeDirectory">, script: string, proxyUrl: string | undefined, timeoutMs: number, helper?: string,
): MxcContainerRequest {
  return buildMxcShellRequest({
    commandLine: powerShellMxcCommandLine(deps.systemRoot, script, deps.probeDirectory),
    cwd: deps.probeDirectory,
    grants: { readwrite: [deps.probeDirectory], readonly: helper === undefined ? [] : [helper], denied: [] },
    env: {
      SYSTEMROOT: deps.systemRoot,
      LOCALAPPDATA: deps.probeDirectory,
      TEMP: deps.probeDirectory,
      TMP: deps.probeDirectory,
      PATH: `${win32SystemBinary("", { SystemRoot: deps.systemRoot })};${deps.systemRoot}`,
    },
    proxyUrl,
    timeoutMs,
  });
}

/** One fixed start of PowerShell in a container without a proxy entry, the form a parser prefers. */
export async function probeMxcStartWithoutProxy(deps: DetectMxcSupportDeps): Promise<MxcStartSupport> {
  const { windowsBuild } = deps;
  const wxcExec = wxcExecPathFor(deps.resourcePath, deps.arch);
  if (wxcExec === undefined) return { state: "unavailable", reason: "unsupported-arch", windowsBuild, detail: "unsupported-arch" };
  const request = buildMxcStartRequest(deps, "exit 0", undefined, MXC_START_PROBE_TIMEOUT_MS);
  const { code, stdout, stderr } = await deps.run(wxcExec, mxcRequestArgs(request, wxcExec), MXC_START_PROBE_TIMEOUT_MS + MXC_START_LAUNCHER_GRACE_MS);
  const start = classifyMxcStartProbe(code, stdout, stderr);
  return start.ok ? { state: "available", windowsBuild } : { state: "unavailable", reason: start.reason, windowsBuild, detail: start.detail };
}

// The slow half of detectMxcSupport (a cold container start; up to a minute): run after detectMxcPrerequisites passed, off the boot path.
export async function probeMxcPowerShellStart(
  deps: DetectMxcSupportDeps, openListener?: typeof openInvocationProxyListener, early?: MxcEarlyStartAnswer,
): Promise<MxcStartSupport> {
  const isWindows = deps.platform === "win32";
  const unavailable = (reason: MxcUnavailableReason, detail: string): MxcStartSupport => ({
    state: "unavailable",
    reason,
    windowsBuild: deps.windowsBuild,
    detail,
  });
  const wxcExec = wxcExecPathFor(deps.resourcePath, deps.arch);
  if (wxcExec === undefined) return unavailable("unsupported-arch", isWindows ? "unsupported-arch" : `arch ${deps.arch}`);
  const buildRequest = (script: string, proxyUrl: string, timeoutMs: number, helper?: string) =>
    buildMxcStartRequest(deps, script, proxyUrl, timeoutMs, helper);
  const buildPlainRequest = (timeoutMs: number) => buildRequest("exit 0", "http://127.0.0.1:9", timeoutMs);
  // Off Windows, request construction errors propagate to the caller.
  const nonWindowsRequest = isWindows ? undefined : buildPlainRequest(MXC_START_PROBE_TIMEOUT_MS);
  const launch = async (request: MxcContainerRequest, timeoutMs: number) => {
    const started = await deps.run(wxcExec, mxcRequestArgs(request, wxcExec), timeoutMs + MXC_START_LAUNCHER_GRACE_MS);
    return { request, started };
  };

  const measure = isWindows && openListener !== undefined;
  const available = { state: "available", windowsBuild: deps.windowsBuild } as const;
  const supportFrom = ({ code, stdout, stderr }: MxcRunResult): MxcStartSupport => {
    const start = classifyMxcStartProbe(code, stdout, stderr);
    return start.ok ? available : unavailable(start.reason, start.detail);
  };
  let rawIpProbe: MxcRawIpProbeVerdict = { rawIp: "unknown", reason: "listener-unavailable", reachableTargets: [], udpArrival: "unmeasured" };
  let result: Awaited<ReturnType<typeof launch>> | undefined;
  try {
    if (measure) {
      const deadline = Date.now() + MXC_START_PROBE_TIMEOUT_MS;
      const measurementDeadline = deadline - MXC_START_EXIT_RESERVE_MS;
      const controller = new AbortController();
      const { signal } = controller;
      const expiry = setTimeout(() => controller.abort(), MXC_START_PROBE_TIMEOUT_MS);
      const expired = () => signal.aborted || Date.now() >= deadline;
      let closeTcp: (() => Promise<void>) | undefined;
      let closeUdp: (() => Promise<void>) | undefined;
      let closing: Promise<boolean> | undefined;
      const cleanup = () => closing ??= Promise.all([
        closeTcp && closeMxcStartupListener(closeTcp),
        closeUdp && closeMxcStartupListener(closeUdp),
      ]).then(results => results.every(result => result !== false));
      const handleExpiry = () => { void cleanup(); };
      signal.addEventListener("abort", handleExpiry, { once: true });
      try {
        const probeId = randomBytes(16).toString("hex");
        const controlHost = `127.${[...randomBytes(3)].join(".")}`;
        let controlRefused = false;
        const opening = openListener({
          upstream: () => undefined,
          onRefused: (destination) => { if (destination === controlHost) controlRefused = true; },
          admission: {
            signal,
            assertCanBind: () => { if (expired()) throw new Error("MXC startup deadline reached"); },
            acceptsConnections: () => !expired(),
            adopt: (release) => { closeTcp = release; },
          },
        }).then((bound) => {
          if (signal.aborted) {
            if (closeTcp === undefined) void closeMxcStartupListener(bound.close);
          } else {
            closeTcp = bound.close;
          }
          return bound;
        });
        const listener = await raceWithAbort(opening, signal).catch(() => undefined);
        if (listener === undefined) {
          void cleanup();
          const startBudget = deadline - Date.now();
          if (expired()) return unavailable("powershell-start-failed", "startup-deadline");
          result = await launch(buildPlainRequest(startBudget), startBudget);
        } else {
          const lookupBudget = Math.min(MXC_HOST_NETWORK_LOOKUP_TIMEOUT_MS, measurementDeadline - Date.now());
          const hostNetwork = lookupBudget > 0 ? await raceWithAbort(lookupMxcHostNetwork(deps, lookupBudget), signal) : undefined;
          const lan = hostNetwork?.lan;
          let udp: Awaited<ReturnType<typeof openMxcRawIpUdpListener>>;
          if (lan !== undefined) {
            const binding = openMxcRawIpUdpListener(lan.address, probeId, measurementDeadline, release => { closeUdp = release; }).then((bound) => {
              if (bound === undefined) return undefined;
              if (signal.aborted) {
                if (closeUdp === undefined) void closeMxcStartupListener(bound.close);
              } else {
                closeUdp = bound.close;
              }
              return bound;
            });
            udp = await raceWithAbort(binding, signal);
          }
          if (expired()) return unavailable("powershell-start-failed", "startup-deadline");
          const startBudget = deadline - Date.now();
          // The helper is checked against its pin right before the spawn and again after it; a changed file
          // withholds the capability evidence rather than trusting part of it.
          const probeHelper = deps.probeHelper;
          const before = probeHelper?.check();
          if (probeHelper !== undefined && before !== undefined) log.warn(mxcProbeHelperWarning(probeHelper.path, before, "before-spawn"));
          const helper = probeHelper !== undefined && before === undefined ? probeHelper.path : undefined;
          const script = buildMxcRawIpProbeScript(probeId, listener.port, controlHost, lan, udp, measurementDeadline, helper);
          try {
            result = await launch(buildRequest(script, listener.url, startBudget, helper), startBudget);
          } finally {
            const started = result?.started;
            const parsed = started?.code === 0 && !expired()
              ? parseMxcRawIpProbeEvidence(started.stdout, probeId, started.stderr) : undefined;
            const after = helper === undefined ? undefined : probeHelper?.check();
            if (helper !== undefined && after !== undefined) log.warn(mxcProbeHelperWarning(helper, after, "after-spawn"));
            const helperHeld = helper !== undefined && after === undefined;
            const evidence = parsed === undefined || helperHeld ? parsed : { ...parsed, capabilitySids: null };
            if (started !== undefined) early?.onAnswer(supportFrom(started));
            const watch = udp?.observe(evidence?.udp ?? "unmeasured", MXC_RAW_IP_TARGET_TIMEOUT_MS);
            const udpArrival = await (watch && early ? raceWithAbort(watch, early.signal).catch(() => undefined) : watch) ?? "unmeasured";
            rawIpProbe = classifyMxcRawIpProbe(evidence, controlRefused, udpArrival, {
              hostIpv6Route: hostNetwork?.hostIpv6Route ?? "unknown",
              launchMode: result?.request.runtimeConfig?.networkProxy === listener.url ? "proxy" : undefined,
            });
          }
        }
      } finally {
        try {
          const closed = await raceWithAbort(cleanup(), signal).catch(() => false);
          if (!closed) {
            rawIpProbe = { rawIp: "unknown", reason: "cleanup-failed", reachableTargets: rawIpProbe.reachableTargets, udpArrival: rawIpProbe.udpArrival };
          }
        } finally {
          clearTimeout(expiry);
          signal.removeEventListener("abort", handleExpiry);
        }
      }
    } else {
      result = await launch(nonWindowsRequest ?? buildPlainRequest(MXC_START_PROBE_TIMEOUT_MS), MXC_START_PROBE_TIMEOUT_MS);
    }
    const { request, started } = result;
    if (!isWindows && started.code !== 0) {
      const { code, stdout, stderr } = started;
      const lines = outputLines(stdout, stderr);
      const detail = (lines.find(isBaseContainerStartDiagnostic) ?? lines[0] ?? `exit ${String(code)}`).slice(0, 500);
      const isSessionFailure = (code !== null && (code >>> 0) === 0xc0000142) || /STATUS_DLL_INIT_FAILED|0xC0000142/i.test(`${stdout}\n${stderr}`);
      return unavailable(isSessionFailure ? "unverified-session" : "powershell-start-failed", detail);
    }
    const support = supportFrom(started);
    if (support.state !== "available" || !measure) return support;
    log.info({ launcherSha256: pinnedWxcExecSha256(deps.arch), schema: request.version,
      network: request.network, windowsBuild: deps.windowsBuild }, "MXC raw IP startup measurement");
    if (rawIpProbe.udpArrival !== "arrived" && rawIpProbe.reachableTargets.length > 0) log.warn("raw-ip-reachable");
    return { ...available, rawIpProbe };
  } catch (error) {
    return unavailable("powershell-start-failed", isWindows ? "launch-rejected" : errorMessage(error));
  } finally {
    if (rawIpProbe.udpArrival === "arrived") log.warn("raw-ip-reachable (udp)");
  }
}

// The filesystem lists of one MXC launch, already ranked.
export interface MxcFilesystemGrants {
  readonly readwrite: readonly string[];
  readonly readonly: readonly string[];
  readonly denied: readonly string[];
  // Protected write denies whose parent is missing: nothing is created or denied, the name is checked after the run.
  readonly watched?: readonly MxcWatchedRow[];
}

const rankedGrantIdentities = new WeakMap<MxcFilesystemGrants, string>();

export function mxcRankedGrantIdentity(grants: MxcFilesystemGrants): string | undefined {
  return rankedGrantIdentities.get(grants);
}

/** An absent protected name with the deepest existing folder above it, as admitted for this launch. */
export interface MxcWatchedRow {
  readonly path: string;
  readonly anchor: string;
  readonly volumeSerial: string;
  readonly fileId: string;
  /** Linux: the anchor's birth time in ns where its filesystem reports one, so a reused inode number is not taken for it. */
  readonly birth?: string;
}

/** The spelling ranker's result: it admits nothing, so its watched rows carry no identity and no launch accepts them. */
export type MxcSpelledGrants = Omit<MxcFilesystemGrants, "watched"> & { readonly watched?: readonly string[] };

export { isWindowsPathAtOrUnder };

export function strictlyUnder(child: string, parent: string): boolean {
  return foldPath(child) !== foldPath(parent) && isWindowsPathAtOrUnder(child, parent);
}

// A floor row names a directory with a trailing separator; MXC then opens the path as one and refuses a file there (ERROR_DIRECTORY).
function withoutTrailingSeparator(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  return trimmed.length === 0 || trimmed.endsWith(":") ? path : trimmed;
}

function dedupe(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const path of paths) {
    const key = foldPath(path);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(winPath.normalize(path));
  }
  return out;
}

export interface MxcDirectoryEntry {
  readonly name: string;
  // "reparse-directory": a directory behind a reparse point that is not a link (a cloud placeholder such as OneDrive Files On-Demand). Its contents
  // cannot be walked, yet the shell can read them, so it is denied as a whole. A "link" (symlink or junction) is not descended.
  readonly kind: "file" | "directory" | "link" | "reparse-directory";
}

interface MxcRule {
  readonly path: string;
  readonly kind: "readwrite" | "readonly" | "deny";
}

const PATTERN_SEGMENT = /[*?]/;
const WINDOWS_ABSOLUTE = /^(?:[a-z]:[\\/]|[\\/]{2})/i;
// Bounds the one walk all pattern denies share per spawn; past it the spawn fails closed.
const MXC_PATTERN_WALK_LIMIT = 20_000;
/** Bounds the walk of one folder that is closed, instead of the spawn refused, when it is passed. A Python install holds over 23,000 entries. */
const MXC_FOLDER_WALK_LIMIT = 100_000;
/** The matching files of one folder, as the container request spells them: a quarter of what the whole request may hold. */
const MXC_FOLDER_MATCH_CHARACTERS = 256 * 1024;

class PatternDenyRefusal extends Error {
  constructor(readonly pattern: string, reason: string) {
    super(`Windows sandbox policy cannot hold pattern deny: ${pattern} (${reason})`);
  }
}

function patternDenyRefusal(pattern: string, reason: string): Error {
  return new PatternDenyRefusal(pattern, reason);
}

/** A readable folder whose pattern matches were found before the launch is ranked, so that ranking need not walk it. */
export interface MxcMatchedFolder {
  readonly folder: string;
  /** Every pattern the matches answer for. With any other pattern the ranking walks the folder itself. */
  readonly patterns: readonly string[];
  readonly matches: readonly string[];
}

// The one spelling a pattern's walk prefix and matcher both use: drive-absolute with an upper-case drive, or relative; one separator;
// `.` dropped; `..` resolved only before the first wildcard. Components Win32 would open under another name are refused.
function normalizedPatternSpelling(pattern: string): string {
  const refuse = () => patternDenyRefusal(pattern, "cannot normalize the spelling");
  const path = stripExtendedPathPrefix(pattern);
  const drive = /^[a-z]:[\\/]/i.test(path);
  if (!drive && /^[\\/]|:/.test(path)) throw refuse();
  const components: string[] = [];
  let wildcard = false;
  for (const component of path.slice(drive ? 3 : 0).split(/[\\/]+/)) {
    if (component === "" || component === ".") continue;
    if (component === "..") {
      if (wildcard || components.length === 0) throw refuse();
      components.pop();
      continue;
    }
    // `~` and digits may be a short name; that is judged against the directory listings (shortNameRefusal).
    if (!isPlainWindowsPathComponent(component.replace(/[*?%~]/g, "_"))) throw refuse();
    wildcard ||= PATTERN_SEGMENT.test(component);
    components.push(component);
  }
  if (components.length === 0) throw refuse();
  const body = components.join("\\") + (/[\\/]$/.test(path) ? "\\" : "");
  return drive ? `${path.slice(0, 1).toUpperCase()}:\\${body}` : body;
}

interface CompiledPatternDeny {
  readonly pattern: string;
  readonly matches: (path: string) => boolean;
}

function compiledPattern(pattern: string): CompiledPatternDeny {
  const glob = pattern.replaceAll("\\", "/");
  const anywhere = WINDOWS_ABSOLUTE.test(pattern) || glob.startsWith("**");
  return { pattern, matches: compileGlobMatcher(anywhere ? glob : `**/${glob}`, { caseInsensitive: true }) };
}

// Every pattern's last segment must match an entry's name, so a name lookup narrows the full matches an entry needs to a handful.
function patternMatcher(patterns: readonly CompiledPatternDeny[]): (path: string, name: string) => boolean {
  const byName = new Map<string, CompiledPatternDeny[]>();
  const bySegment: Array<{ readonly segment: RegExp; readonly pattern: CompiledPatternDeny }> = [];
  const always: CompiledPatternDeny[] = [];
  for (const compiled of patterns) {
    const last = compiled.pattern.replaceAll("\\", "/").split("/").at(-1) ?? "";
    if (last === "" || last.includes("**")) always.push(compiled);
    else if (PATTERN_SEGMENT.test(last) || !/^[\x20-\x7e]*$/.test(last)) bySegment.push({ segment: globToRegExp(last, { caseInsensitive: true }), pattern: compiled });
    else {
      const key = last.toLowerCase();
      byName.set(key, [...(byName.get(key) ?? []), compiled]);
    }
  }
  const test = ({ matches }: CompiledPatternDeny, path: string): boolean => {
    const slashed = path.replaceAll("\\", "/");
    return matches(slashed) || matches(`${slashed}/`);
  };
  return (path, name) => {
    for (const compiled of always) if (test(compiled, path)) return true;
    for (const compiled of byName.get(name.toLowerCase()) ?? []) if (test(compiled, path)) return true;
    for (const { segment, pattern } of bySegment) if (segment.test(name) && test(pattern, path)) return true;
    return false;
  };
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

interface SpelledPatternDeny {
  readonly requested: string;
  readonly pattern: string;
}

// Where a pattern row ended: walked (every existing match beneath a grant it reaches is returned) or outside every grant.
type PatternOutcome = "walked" | "outside-reach";

// An 8.3 short name opens its object but is never listed, so no walk or match can see what it names.
function shortNameRefusal(pattern: string, name: string): Error {
  return patternDenyRefusal(pattern, `${name} is an 8.3 short name`);
}

function literalPatternPrefix(pattern: string): string {
  const segments = pattern.split("\\");
  const literal = segments.slice(0, segments.findIndex((segment) => PATTERN_SEGMENT.test(segment)));
  return literal.join("\\") + (literal.length === 1 ? "\\" : "");
}

// Native rules are literal paths. The admitted launch policy denies existing pattern matches, including in writable grants.
// A new match is covered at the next launch. Unanchored patterns cover every granted root, and all patterns share one walk cap.
function expandPatternDenies(
  patterns: readonly SpelledPatternDeny[],
  rules: readonly MxcRule[],
  exists: (path: string) => boolean,
  list: ((directory: string) => Iterable<MxcDirectoryEntry> | undefined) | undefined,
  allowWritableMatches = false,
  // Whether a lookup of the path opens an object; a `~digit` name it opens that no listing holds is a short name.
  named?: (path: string) => boolean,
  strict?: {
    readonly roots?: readonly string[];
    readonly spend: () => void;
    readonly visit?: (directory: string, entry: MxcDirectoryEntry) => boolean;
  },
  matchedFolders: readonly MxcMatchedFolder[] = [],
  limit = MXC_PATTERN_WALK_LIMIT,
): { readonly matches: string[]; readonly outcomes: ReadonlyMap<string, PatternOutcome> } {
  const grants = rules.filter((rule) => rule.kind !== "deny");
  const compiled: CompiledPatternDeny[] = [];
  const outcomes = new Map<string, PatternOutcome>();
  const walkRoots = new Map<string, { readonly root: string; readonly pattern: string }>();
  const addRoot = (root: string, pattern: string): void => {
    strict?.spend();
    let present: boolean;
    try { present = exists(root); }
    catch (error) { throw patternDenyRefusal(pattern, errorMessage(error)); }
    if (present && !walkRoots.has(foldPath(root))) walkRoots.set(foldPath(root), { root, pattern });
  };
  for (const { requested, pattern } of patterns) {
    if (!WINDOWS_ABSOLUTE.test(pattern)) {
      if (grants.length === 0) { outcomes.set(requested, "outside-reach"); continue; }
      if (!allowWritableMatches && grants.some((rule) => rule.kind === "readwrite")) throw patternDenyRefusal(requested, "an unanchored pattern reaches a writable grant");
      if (list === undefined) throw patternDenyRefusal(requested, "no directory lister");
      compiled.push(compiledPattern(pattern));
      for (const rule of grants) addRoot(rule.path, requested);
      outcomes.set(requested, "walked");
      continue;
    }
    const prefix = literalPatternPrefix(pattern);
    const reached = grants.filter((rule) => isWindowsPathAtOrUnder(rule.path, prefix) || isWindowsPathAtOrUnder(prefix, rule.path));
    if (reached.length === 0) { outcomes.set(requested, "outside-reach"); continue; }
    // The most specific rule at or above the pattern's literal prefix decides what the shell may do there.
    const nearest = rules.filter((rule) => isWindowsPathAtOrUnder(prefix, rule.path))
      .sort((a, b) => foldPath(b.path).length - foldPath(a.path).length)[0];
    if (!allowWritableMatches && (nearest?.kind === "readwrite" || reached.some((rule) => rule.kind === "readwrite" && isWindowsPathAtOrUnder(rule.path, prefix)))) {
      throw patternDenyRefusal(requested, "the shell can write where it matches");
    }
    if (list === undefined) throw patternDenyRefusal(requested, "no directory lister");
    compiled.push(compiledPattern(pattern));
    // Every grant inside the prefix is its own root: the walk from the prefix does not pass links, and a grant can sit behind one.
    for (const root of [...(nearest?.kind === "readonly" || (allowWritableMatches && nearest?.kind === "readwrite") ? [prefix] : []),
      ...reached.filter((rule) => strictlyUnder(rule.path, prefix)).map((rule) => rule.path)]) {
      addRoot(root, requested);
    }
    outcomes.set(requested, "walked");
  }
  for (const root of strict?.roots ?? []) walkRoots.set(foldPath(root), { root, pattern: root });
  if ((compiled.length === 0 && strict?.roots === undefined) || list === undefined) return { matches: [], outcomes };
  const matched = patternMatcher(compiled);
  const known = matchedFolders.filter(({ folder }) => grants.some(rule => foldPath(rule.path) === foldPath(folder)));
  for (const [key, { root }] of walkRoots) if (known.some(({ folder }) => isWindowsPathAtOrUnder(root, folder))) walkRoots.delete(key);
  const out = known.flatMap(({ matches }) => matches);
  // Roots may nest; a directory one walk already listed is not listed again, so nested roots cost nothing extra.
  const listed = new Set<string>();
  // Literal `~digit` components the walk compares with listed names: unanchored ones, and those after an anchored pattern's first wildcard.
  const shortNameCandidates = patterns.flatMap(({ requested, pattern }) => {
    const segments = pattern.split("\\");
    const first = WINDOWS_ABSOLUTE.test(pattern) ? segments.findIndex((segment) => PATTERN_SEGMENT.test(segment)) : 0;
    return segments.slice(first).filter((segment) => !PATTERN_SEGMENT.test(segment) && /~\d/.test(segment)).map((name) => ({ name, requested }));
  });
  let visited = 0;
  for (const { root, pattern } of walkRoots.values()) {
    strict?.spend();
    const pending = [root];
    if (matched(root, winPath.basename(root))) { out.push(root); continue; }
    for (let directory = pending.pop(); directory !== undefined; directory = pending.pop()) {
      if (listed.has(foldPath(directory))) continue;
      const names = new Set<string>();
      try {
        const entries = list(directory);
        // A skipped file does not count as a listing of its case-equivalent sibling.
        if (entries === undefined) continue;
        listed.add(foldPath(directory));
        for (const entry of entries) {
          strict?.spend();
          if (++visited > limit) break;
          const name = entry.name.toLowerCase();
          if (strict !== undefined && names.has(name)) throw new Error("Ambiguous case-equivalent directory entries");
          names.add(name);
          if (strict?.visit !== undefined) {
            if (strict.visit(directory, entry) && entry.kind === "directory") pending.push(winPath.join(directory, entry.name));
            continue;
          }
          const path = `${directory}${directory.endsWith("\\") ? "" : "\\"}${entry.name}`;
          if (entry.kind === "reparse-directory" || matched(path, entry.name)) out.push(path);
          else if (entry.kind === "directory") pending.push(path);
        }
      }
      catch (error) {
        // Removed since its parent was listed: nothing is left to deny.
        if (strict === undefined && errorCode(error) === "ENOENT") continue;
        throw patternDenyRefusal(pattern, `cannot list ${directory} under ${root}: ${errorMessage(error)}`);
      }
      if (visited > limit) throw patternDenyRefusal(pattern, `more than ${limit} entries to check under ${root}`);
      for (const { name, requested } of shortNameCandidates) {
        if (!names.has(name.toLowerCase()) && named?.(winPath.join(directory, name)) === true) throw shortNameRefusal(requested, name);
      }
    }
  }
  return { matches: dedupe(out).sort(), outcomes };
}

/** A read pattern as the ranking names it. */
const patternSpelling = (rule: string): string => stripExtendedPathPrefix(expandMxcPolicyPath(rule));

/**
 * The existing files in one readable folder that these read-deny patterns name. An error, or `closedBy`, means the folder
 * cannot be opened: a pattern names it or a folder above it, matches more than a container request holds, or cannot be judged there.
 */
export function matchReadPatterns(folder: string, rules: readonly string[]): MxcMatchedFolder | { readonly closedBy: string } {
  const ruleOf = new Map(rules.map(rule => [patternSpelling(rule), rule]));
  const requested = [...ruleOf.keys()];
  try {
    return withLocalityDecision(() => withSharedLookups(() => {
      const admitted = admitObligations({ purpose: "mxc-launch", principal: "mxc", rows: [
        { spelling: { path: folder, literal: true }, polarity: { effect: "allow", access: "read" }, source: "per-command" },
      ] });
      requireEnforceable(admitted);
      const grants = consumeObligations(admitted, "mxc-launch");
      const patterns = canonicalPatternSpellings(requested, grants);
      // The walk below sees only what is in the folder, not a pattern that names the folder itself or one above it.
      const over = patterns.find(({ pattern }) => grants.some(({ target }) => userPatternCovers(pattern, target)));
      if (over !== undefined) return { closedBy: ruleOf.get(over.requested) ?? over.requested };
      const present = (path: string): boolean => localFs.lstat(admitLocalRoute(path, { projectMissing: true }).verdict) !== undefined;
      const { matches } = expandPatternDenies(patterns, grants.map(({ target }) => ({ path: target, kind: "readonly" as const })),
        present, listMxcPatternDirectory, true, present, undefined, [], MXC_FOLDER_WALK_LIMIT);
      if (JSON.stringify(matches).length > MXC_FOLDER_MATCH_CHARACTERS) {
        return { closedBy: ruleOf.get(broadestPattern(patterns, matches)) ?? "" };
      }
      return { folder, patterns: requested, matches };
    }));
  } catch (error) {
    if (error instanceof PatternDenyRefusal) return { closedBy: ruleOf.get(error.pattern) ?? error.pattern };
    throw error;
  }
}

/** The pattern that names most of the matches. */
function broadestPattern(patterns: readonly SpelledPatternDeny[], matches: readonly string[]): string {
  const counts = patterns.map(({ requested, pattern }) => {
    const matched = patternMatcher([compiledPattern(pattern)]);
    return { requested, count: matches.filter(path => matched(path, winPath.basename(path))).length };
  });
  return counts.reduce((most, next) => next.count > most.count ? next : most).requested;
}

// The row classes the ranking below reads, each in the order its rows were stated.
export interface MxcPolicyRows {
  // Write and read grants.
  readonly writeGrants: readonly string[];
  readonly readGrants: readonly string[];
  // Read denies a more specific grant re-opens (the Ave home boundary, sandbox private directories, a composer's own list).
  readonly readDenies: readonly string[];
  // The write floor.
  readonly writeFloor: readonly string[];
  readonly requiredWriteDenies: readonly string[];
  readonly ownWorktreeConfigs: readonly string[];
  // The protected read floor (`secrets` rows). A grant at or beneath one is dropped.
  readonly protectedFloor: readonly string[];
  // Host-minted pierces. A grant at or beneath one is not dropped by the floor.
  readonly floorPierces: readonly string[];
  // The user's read denies (`user-deny` rows). A grant at or beneath one is dropped, and no pierce covers it.
  readonly userDenies: readonly string[];
}

function pathAndAncestors(path: string): string[] {
  const paths: string[] = [];
  for (let current = withoutTrailingSeparator(path); ; current = winPath.dirname(current)) {
    paths.push(current);
    if (winPath.dirname(current) === current) return paths;
  }
}

// Whether a user's normalized read deny pattern names `target`, its contents or an ancestor; a relative pattern matches at any depth.
function userPatternCovers(pattern: string, target: string): boolean {
  const glob = pattern.replaceAll("\\", "/");
  const matches = compileGlobMatcher(WINDOWS_ABSOLUTE.test(pattern) || glob.startsWith("**") ? glob : `**/${glob}`, { caseInsensitive: true });
  // With a trailing separator a path names its contents too, so `<dir>\**` covers the directory itself.
  return pathAndAncestors(target).some(path => [path, `${path}/`].some(form => matches(form.replaceAll("\\", "/"))));
}

export function mxcPolicyRows(model: PolicyModel): MxcPolicyRows {
  const paths = (keep: (row: PolicyRow) => boolean): string[] => model.rows.filter(keep).map((row) => row.path);
  const grant = (row: PolicyRow): boolean => !isPolicyFloorRow(row) && row.reason !== "floor-pierce";
  return {
    writeGrants: paths((row) => grant(row) && row.access === "rw"),
    readGrants: paths((row) => grant(row) && row.access === "ro"),
    readDenies: paths((row) => isPolicyFloorRow(row) && row.access === "denied" && row.reason !== "secrets" && row.reason !== "user-deny"),
    writeFloor: paths((row) => isPolicyFloorRow(row) && row.access === "ro"),
    requiredWriteDenies: paths((row) => row.reason === "required-write-deny"),
    ownWorktreeConfigs: paths((row) => isPolicyFloorRow(row) && row.ownWorktreeConfig === true),
    protectedFloor: paths((row) => row.reason === "secrets"),
    floorPierces: paths((row) => row.reason === "floor-pierce"),
    userDenies: paths((row) => row.reason === "user-deny"),
  };
}

// The same ranking over row spellings and caller-supplied lookups, with no admission. No launch uses it; its tests pin the ranking
// and the pattern walk on simulated layouts.
// Drop grants piercing protected floors except explicit history read exceptions; write denies downgrade grants to read-only. Missing write-deny targets stay denied, except the absent names held read-only and watched (absentHeldName). Preserve nested read denies, omit redundant denied ancestors, and drop nonexistent grants.
export function rankMxcRowsBySpelling(
  model: PolicyModel,
  exists: (path: string) => boolean,
  list?: (directory: string) => readonly MxcDirectoryEntry[],
): MxcSpelledGrants {
  const rows = mxcPolicyRows(model);
  // POSIX-rooted floor rows must not turn into current-drive paths.
  const windowsPaths = (paths: readonly string[]): readonly string[] => paths.filter((path) => !/^\/(?!\/)/.test(path));
  const protectedFloor = windowsPaths(rows.protectedFloor);
  const denyWrite = windowsPaths(rows.writeFloor);
  const requiredWriteDenies = new Set(rows.requiredWriteDenies.map(foldPath));
  const ownWorktreeConfigs = new Set(rows.ownWorktreeConfigs.map(foldPath));
  const pierces = rows.floorPierces;
  const userDenies = windowsPaths(rows.userDenies);
  // A relative row is unanchored, as a pattern is: it applies wherever the shell reads, so it is expanded rather than dropped.
  const isPatternDeny = (deny: string): boolean => PATTERN_SEGMENT.test(deny) || !WINDOWS_ABSOLUTE.test(deny);
  for (const pierce of pierces) {
    const rule = userDenies.find((deny) => isPatternDeny(deny)
      ? userPatternCovers(normalizedPatternSpelling(deny), pierce) : isWindowsPathAtOrUnder(pierce, deny));
    if (rule !== undefined) throw userDenyCoversPierce(rule, pierce);
  }
  const floored = (path: string): boolean =>
    userDenies.some((deny) => !isPatternDeny(deny) && isWindowsPathAtOrUnder(path, deny)) ||
    (protectedFloor.some((floor) => isWindowsPathAtOrUnder(path, floor)) &&
    !pierces.some((pierce) => isWindowsPathAtOrUnder(path, pierce)));
  const writeDenied = (path: string): boolean => denyWrite.some((deny) => isWindowsPathAtOrUnder(path, deny));

  const writeGrants = dedupe(rows.writeGrants).filter((path) => exists(path) && !floored(path));
  const readwrite = writeGrants.filter((path) => !writeDenied(path));
  const demoted = writeGrants.filter((path) => writeDenied(path));
  const readGrants = dedupe(rows.readGrants).filter((path) => exists(path) && !floored(path));

  // A pierced floor row is the read exception itself; kept, it would deny the pierced grant as soon as a wider grant contains it. Only the
  // exact row goes: a floor row above a pierce stays, and the more specific read grant carves the pierce out of it.
  const pierced = new Set(pierces.map(foldPath));
  const readDenies = dedupe([...windowsPaths(rows.readDenies), ...protectedFloor.filter((row) => !pierced.has(foldPath(row))), ...userDenies]);
  const literalDenies = readDenies.filter((deny) => !isPatternDeny(deny));
  // Whether reads at `path` are denied: the most specific requested grant or emitted read deny at or above it is a deny (a deny wins a
  // tie). A write-floor row there must not become a read-only grant: being more specific than that deny, the grant would re-open it.
  const requestedGrants = [...readwrite, ...readGrants, ...demoted];
  const depthAbove = (path: string, rules: readonly string[]): number =>
    Math.max(-1, ...rules.filter((rule) => isWindowsPathAtOrUnder(path, rule)).map((rule) => foldPath(rule).length));
  const readDenied = (path: string): boolean => {
    const deny = depthAbove(path, literalDenies.filter((rule) => requestedGrants.some((grant) => strictlyUnder(rule, grant))));
    return deny >= 0 && deny >= depthAbove(path, requestedGrants);
  };

  const readonlyOut: string[] = [...readGrants, ...demoted];
  const denied: string[] = [];
  const heldAbsent: string[] = [];
  for (const deny of dedupe(denyWrite)) {
    if (!readwrite.some((grant) => strictlyUnder(deny, grant))) continue;
    const absentHeld = !exists(deny) && absentHeldName(deny, exists(winPath.dirname(deny)), ownWorktreeConfigs.has(foldPath(deny)));
    if ((exists(deny) || absentHeld) && !readDenied(deny)) {
      readonlyOut.push(deny);
      if (absentHeld) heldAbsent.push(deny);
    } else denied.push(deny);
  }
  const allGrants = [...readwrite, ...readonlyOut];
  const rules: MxcRule[] = [
    ...readwrite.map((path) => ({ path, kind: "readwrite" as const })),
    ...readonlyOut.map((path) => ({ path, kind: "readonly" as const })),
    ...literalDenies.filter((deny) => allGrants.some((grant) => strictlyUnder(deny, grant))).map((path) => ({ path, kind: "deny" as const })),
  ];
  const patternMatches = expandPatternDenies(readDenies.filter(isPatternDeny)
    .map((requested) => ({ requested, pattern: normalizedPatternSpelling(requested) })), rules, exists, list).matches;
  for (const deny of literalDenies) {
    if (allGrants.some((grant) => strictlyUnder(deny, grant))) denied.push(deny);
  }
  // A match removed since the walk needs no deny: checked once more as the policy is handed over.
  const presentMatches = patternMatches.filter((match) => allGrants.some((grant) => strictlyUnder(match, grant) || foldPath(match) === foldPath(grant)) && exists(match));
  const firstMissingOf = (deny: string): string => {
    let firstMissing = winPath.normalize(deny);
    for (;;) {
      const parent = winPath.dirname(firstMissing);
      if (exists(parent)) return firstMissing;
      if (parent === firstMissing) throw new Error(`Windows sandbox policy cannot resolve missing deny: ${deny}`);
      firstMissing = parent;
    }
  };
  const inexact = (deny: string): boolean => !exists(deny) && foldPath(firstMissingOf(deny)) !== foldPath(deny);
  const missingCarriers = new Set(dedupe(denied).filter((deny) => requiredWriteDenies.has(foldPath(deny)) && inexact(deny))
    .map((deny) => foldPath(firstMissingOf(deny))));
  const readDeniedExactly = new Set(literalDenies.map(foldPath));
  const declaredDenies = new Set(denied.map(foldPath));
  const watched: string[] = [];
  const raised = [...dedupe(denied).flatMap((deny) => {
    if (!inexact(deny)) return deny;
    const firstMissing = firstMissingOf(deny);
    // A missing parent cannot carry an exact deny, and a deny on the parent would take its other children: a protected name is
    // watched, and any other deny there refuses the launch.
    if (missingCarriers.has(foldPath(firstMissing))) {
      if (declaredDenies.has(foldPath(firstMissing))) return [];
      if (readDeniedExactly.has(foldPath(deny)) || !requiredWriteDenies.has(foldPath(deny))) throw new Error(t("sandboxPolicy.windowsProtectedWriteRefused", { path: deny }));
      watched.push(deny);
      return [];
    }
    if (allGrants.some((grant) => foldPath(firstMissing) === foldPath(grant)) ||
        !readwrite.some((grant) => strictlyUnder(firstMissing, grant))) {
      throw new Error(`Windows sandbox policy cannot raise missing deny within a writable grant: ${deny}`);
    }
    // The shell cannot create this directory this spawn; recompute precise denies next spawn. Approved file tools can still create it.
    return firstMissing;
  }), ...presentMatches];
  return {
    readwrite: readwrite.map(withoutTrailingSeparator),
    readonly: dedupe(readonlyOut).filter((path) => !readwrite.some((grant) => foldPath(grant) === foldPath(path))).map(withoutTrailingSeparator),
    denied: dedupe(raised).filter((path, index, paths) =>
      !paths.some((parent, parentIndex) => parentIndex !== index && isWindowsPathAtOrUnder(path, parent))).map(withoutTrailingSeparator),
    ...withWatched(dedupe([...watched, ...heldAbsent]), raised, path => path),
  };
}

// The watched rows no raised deny already covers.
function withWatched<T>(watched: readonly T[], denied: readonly string[], pathOf: (row: T) => string): { readonly watched?: readonly T[] } {
  const open = watched.filter(row => !denied.some(deny => isWindowsPathAtOrUnder(pathOf(row), deny)));
  return open.length > 0 ? { watched: open } : {};
}

function expandMxcPolicyPath(path: string): string {
  return WINDOWS_ABSOLUTE.test(path) ? path : expandLeadingTilde(expandWindowsEnvRefs(path));
}

export function isMxcReadPattern(path: string): boolean {
  const spelling = stripExtendedPathPrefix(expandMxcPolicyPath(path));
  return /^[a-z]:[\\/]/i.test(spelling)
    ? PATTERN_SEGMENT.test(spelling)
    : !/^[\\/]|:/u.test(spelling);
}

function* listMxcPatternDirectory(directory: string, strict = false, record?: MxcPolicyRecord): Iterable<MxcDirectoryEntry> {
  const route = admitLocalRoute(directory);
  if (route.followedLink) throw new Error("A directory changed while expanding a read deny");
  if ((record === undefined ? localFs.lstat(route.verdict) : record.stamp(route.verdict.path))?.isDirectory() !== true) {
    if (strict) throw new Error("Listed directory changed");
    return;
  }
  const opened = localFs.opendir(route.verdict);
  try {
    for (let entry = opened.readSync(); entry !== null; entry = opened.readSync()) {
      if (!entry.isSymbolicLink()) {
        yield { name: entry.name, kind: entry.isDirectory() ? "directory" : "file" };
        continue;
      }
      // A listing reports every reparse point as a link; lstat tells a real link from a placeholder directory.
      const path = winPath.join(route.verdict.path, entry.name);
      // A link can become a folder in place, which its own time shows and its parent's does not.
      const target = record === undefined ? localFs.lstat(admitLocalPath(path)) : record.stamp(path);
      // Removed since the listing: nothing is left to deny.
      if (target === undefined) {
        if (strict) throw new Error("Listed reparse entry changed");
        continue;
      }
      yield { name: entry.name, kind: target.isSymbolicLink() ? "link" : target.isDirectory() ? "reparse-directory" : "file" };
    }
  } finally {
    opened.closeSync();
  }
}

// A policy row as the obligation the ranking below reads. `secrets` rows are the protected floor: a grant at or beneath one is dropped
// unless a pierce covers it. `user-deny` rows drop it too, and no pierce covers them. `ave-home` and `read-boundary` rows are read
// masks a grant at their own path or beneath them re-opens. A read deny is a pattern by its spelling; its matches are admitted when
// the launch is ranked.
function obligationRowsOf(model: PolicyModel): {
  readonly rows: readonly ObligationRow[]; readonly patterns: readonly string[]; readonly userPatterns: readonly string[];
  readonly required: ReadonlySet<string>;
  readonly otherWriteDenies: ReadonlySet<string>;
  readonly ownWorktreeConfigs: ReadonlySet<string>;
} {
  const rows: ObligationRow[] = [];
  const required = new Set<string>();
  const otherWriteDenies = new Set<string>();
  const ownWorktreeConfigs = new Set<string>();
  const patterns = new Set<string>();
  const userPatterns = new Set<string>();
  let sessionRoot: string | undefined;
  for (const row of model.rows) {
    const spelling = { path: expandMxcPolicyPath(row.path), literal: true } as const;
    if (isPolicyFloorRow(row)) {
      const mark = row.savedRule === undefined ? {} : { savedRule: row.savedRule };
      if (row.access === "ro") {
        rows.push({ spelling, polarity: { effect: "deny", access: "write" }, source: "per-command", ...mark });
        if (row.reason === "required-write-deny") required.add(spelling.path);
        else otherWriteDenies.add(foldPath(spelling.path));
        if (row.ownWorktreeConfig === true) ownWorktreeConfigs.add(foldPath(spelling.path));
      }
      else if (isMxcReadPattern(row.path)) {
        patterns.add(patternSpelling(row.path));
        if (row.reason === "user-deny") userPatterns.add(patternSpelling(row.path));
      } else {
        const source = row.reason === "secrets" ? "floor" : row.reason !== "user-deny" ? "read-mask" : row.openToEveryContainer ? "saved-system-file" : "settings";
        rows.push({ spelling, polarity: { effect: "deny", access: "read" }, source, ...mark });
      }
    } else if (row.reason === "floor-pierce") {
      // The saved-session read exception is withheld on Windows.
      sessionRoot ??= sessionStorePath();
      if (!isWindowsPathAtOrUnder(row.path, sessionRoot)) rows.push({ spelling, polarity: { effect: "allow", access: "lookup" }, source: "per-command" });
    } else {
      rows.push({ spelling, polarity: { effect: "allow", access: row.access === "rw" ? "write" : "read" }, source: row.reason === "user-grant" ? "settings" : "per-command" });
    }
  }
  return { rows, patterns: [...patterns], userPatterns: [...userPatterns], required, otherWriteDenies, ownWorktreeConfigs };
}

interface CanonicalPatternDeny extends SpelledPatternDeny {
  // The admitted object of the literal prefix; undefined for an unanchored pattern.
  readonly prefix: AdmittedObligation | undefined;
}

// A literal prefix is admitted the way a grant is, so the walk and the matcher use the final path the grants carry.
// A prefix that cannot be admitted, or that overlaps a grant under the requested spelling but resolves outside every grant, refuses the launch.
function canonicalPatternSpellings(patterns: readonly string[], grants: readonly AdmittedObligation[],
  ordinary: readonly AdmittedObligation[] = grants, record?: MxcPolicyRecord): CanonicalPatternDeny[] {
  const spelled = patterns.map((requested) => ({ requested, pattern: normalizedPatternSpelling(requested) }));
  const prefixes = [...new Set(spelled.filter(({ pattern }) => WINDOWS_ABSOLUTE.test(pattern)).map(({ pattern }) => literalPatternPrefix(pattern)))];
  // Each `~digit` prefix component with its parent: the component is a short name when it opens an object its parent does not list.
  const shortNames = prefixes.flatMap(prefix => prefix.split("\\").flatMap((name, index, components) => index === 0 || !/~\d/.test(name) ? []
    : [{ name, parent: literalPatternPrefix(`${components.slice(0, index).join("\\")}\\*`), child: components.slice(0, index + 1).join("\\") }]));
  const set = admitObligations({ purpose: "mxc-launch", principal: "mxc", rows: [...new Set([...prefixes, ...shortNames.flatMap(({ parent, child }) => [parent, child])])].map(path => ({
    spelling: { path, literal: true }, polarity: { effect: "allow", access: "lookup" }, source: "command-operand",
  })) });
  record?.admit(set);
  // Whether a name is a short name is asked of folders and names the record does not hold.
  if (patterns.some(pattern => /~\d/.test(pattern))) record?.leaveUnchecked("short name pattern");
  const admitted = new Map(consumeObligations(set, "mxc-launch").map(entry => [entry.origin.row, entry]));
  const unresolved = new Map(set.unresolved.map(entry => [entry.origin.row, entry.reason]));
  return spelled.map(({ requested, pattern }) => {
    if (!WINDOWS_ABSOLUTE.test(pattern)) return { requested, pattern, prefix: undefined };
    const spelledPrefix = literalPatternPrefix(pattern);
    const prefix = admitted.get(spelledPrefix);
    if (prefix === undefined) {
      throw patternDenyRefusal(requested, `its literal prefix cannot be admitted: ${unresolved.get(spelledPrefix) ?? "incomplete-walk"}`);
    }
    for (const { name, parent, child } of shortNames) {
      if (!isWindowsPathAtOrUnder(spelledPrefix, child)) continue;
      const directory = admitted.get(parent);
      const opened = admitted.get(child);
      if (directory === undefined || opened === undefined) throw patternDenyRefusal(requested, `cannot tell whether ${name} is an 8.3 short name`);
      if (opened.kind !== "missing" && ![...listMxcPatternDirectory(directory.target)].some(entry => entry.name.toLowerCase() === name.toLowerCase())) {
        throw shortNameRefusal(requested, name);
      }
    }
    const overlaps = (a: string, b: string) => isWindowsPathAtOrUnder(a, b) || isWindowsPathAtOrUnder(b, a);
    // Reach: a grant's admitted final path is at, under or above the prefix's admitted final path.
    // Overlap: the same relation by object identity chain, or between the requested prefix spelling and a grant's final
    // path or requested row. Overlap without reach is refused: the spellings disagree on where the prefix is, so a walk
    // from its final path cannot be shown to cover what the grant opens.
    // Ordinary grants are judged on their own, so a discovery read cannot supply the reach for a prefix spelled beneath one.
    for (const set of new Set([ordinary, grants])) {
      const reaches = set.some(grant => overlaps(grant.target, prefix.target));
      if (!reaches && set.some(grant => obligationWithin(grant, prefix) || obligationWithin(prefix, grant)
        || overlaps(spelledPrefix, grant.target) || overlaps(spelledPrefix, stripExtendedPathPrefix(grant.origin.row)))) {
        throw patternDenyRefusal(requested, "its literal prefix overlaps a grant but resolves outside every grant");
      }
    }
    const rest = pattern.slice(spelledPrefix.replace(/\\$/, "").length + 1);
    return { requested, pattern: `${prefix.target.replace(/[\\/]+$/, "")}\\${rest}`, prefix };
  });
}

// Why a reached deny row is left open. The reasons are closed; each names the row by its origin and carries its evidence.
export type MxcDenyException =
  // A floor row whose read grant at the same path takes its place; `grant` is that grant's row.
  | { readonly reason: "lifted-floor"; readonly row: string; readonly grant: string }
  // A host read mask the grant at its own path carves open; `grant` is that grant's row.
  | { readonly reason: "read-mask-carve-out"; readonly row: string; readonly grant: string };

export interface MxcDenyOutcomeInput {
  readonly denies: readonly AdmittedObligation[];
  readonly exceptions: readonly MxcDenyException[];
  readonly patterns: readonly CanonicalPatternDeny[];
  readonly outcomes: ReadonlyMap<string, PatternOutcome>;
  // The grants a pattern prefix is judged against.
  readonly reachable: readonly AdmittedObligation[];
  // This launch's reach: the grants left after every deny.
  readonly reach: readonly AdmittedObligation[];
  readonly result: MxcFilesystemGrants;
}

function isPinnedWatchedAncestor(grant: AdmittedObligation, deny: AdmittedObligation): boolean {
  const identity = grant.identity;
  return grant.kind === "dir" && identity !== null && deny.chain.some(ancestor =>
    ancestor.volumeSerial === identity.volumeSerial && ancestor.fileId === identity.fileId);
}

function watchedHolds(deny: AdmittedObligation, input: MxcDenyOutcomeInput): boolean {
  const { result, reach } = input;
  if (deny.polarity.access !== "write" || deny.kind !== "missing" || !(result.watched ?? []).some(row =>
    foldPath(row.path) === foldPath(deny.target) && foldPath(row.anchor) === foldPath(deny.anchorTarget)
    && row.volumeSerial === deny.anchor.volumeSerial && row.fileId === deny.anchor.fileId)) return false;
  const covering = result.readwrite.filter(path => isWindowsPathAtOrUnder(deny.target, path));
  return covering.length > 0 && covering.every(path => {
    const grants = reach.filter(grant => grant.polarity.effect === "allow" && grant.polarity.access === "write"
      && foldPath(grant.target) === foldPath(path));
    return grants.length > 0 && grants.every(grant => isPinnedWatchedAncestor(grant, deny));
  });
}

function exceptionHolds(deny: AdmittedObligation, input: MxcDenyOutcomeInput): boolean {
  // The named grant row is in this launch's reach at the deny's own path, with an access the reason accepts.
  const granted = (row: unknown, access: readonly string[]) => typeof row === "string" && input.reach.some(grant =>
    grant.origin.row === row && grant.polarity.effect === "allow" && access.includes(grant.polarity.access)
    && foldPath(grant.target) === foldPath(deny.target));
  return input.exceptions.filter(candidate => candidate.row === deny.origin.row).some(exception => {
    switch (exception.reason) {
      case "lifted-floor":
        return deny.origin.source === "floor" && granted(exception.grant, ["read"]);
      case "read-mask-carve-out":
        return deny.origin.source === "read-mask" && granted(exception.grant, ["read", "write"]);
      default:
        return false;
    }
  });
}

const DENY_EXCEPTION_REASONS: ReadonlySet<string> = new Set(["lifted-floor", "read-mask-carve-out"] satisfies MxcDenyException["reason"][]);

// Every admitted deny row and every pattern row ends stamped (denied in the result), carried (no granted path reaches it),
// excepted (a closed reason whose evidence this launch holds), watched (an absent protected name recorded with its anchor's
// identity), or the launch is refused.
export function assertMxcDenyOutcomes(input: MxcDenyOutcomeInput): void {
  const { denies, patterns, outcomes, reachable, result } = input;
  const unheld = (row: string) => new Error(`Windows sandbox policy left a deny without an outcome: ${row}`);
  const unknown = input.exceptions.find(exception => !DENY_EXCEPTION_REASONS.has(exception.reason));
  if (unknown !== undefined) {
    throw new Error(`Windows sandbox policy named an unknown deny exception for ${unknown.row}: ${String(unknown.reason)}`);
  }
  const isDenied = indexMxcPaths(result.denied);
  for (const deny of denies) {
    const write = deny.polarity.access === "write";
    if (deny.origin.source === "protected-launch-read" && [...result.readwrite, ...result.readonly]
      .some(grant => isWindowsPathAtOrUnder(grant, deny.target))) throw unheld(deny.origin.row);
    const stamped = isDenied(deny.target)
      || (write && result.readonly.some(path => foldPath(path) === foldPath(deny.target)));
    const grants = [...result.readwrite, ...(write ? [] : result.readonly)];
    // A grant beneath the deny reaches it too, except a read-mask carve-out or the read grant a floor pierce admits.
    const beneath = deny.origin.source === "read-mask" ? [] : deny.origin.source === "floor" ? result.readwrite : grants;
    const reached = grants.some(grant => isWindowsPathAtOrUnder(deny.target, grant)) || beneath.some(grant => strictlyUnder(grant, deny.target));
    if (!stamped && reached && !watchedHolds(deny, input) && !exceptionHolds(deny, input)) throw unheld(deny.origin.row);
  }
  for (const { requested, pattern, prefix } of patterns) {
    const outcome = outcomes.get(requested);
    if (outcome === undefined) throw unheld(requested);
    if (outcome === "outside-reach" && (prefix === undefined ? reachable.length > 0
      : reachable.some(grant => isWindowsPathAtOrUnder(grant.target, prefix.target) || isWindowsPathAtOrUnder(prefix.target, grant.target)))) {
      throw unheld(`${requested} (${pattern})`);
    }
  }
}

// The Windows container adapter: policy rows in, the three container lists out. Every row is admitted to the object it names
// first, and the ranking compares those objects, never spellings.
export interface MxcRankedPath {
  readonly path: string;
  readonly obligation: AdmittedObligation;
  readonly requiredWriteDeny?: true;
}

export interface MxcProtectedReadScan {
  readonly deadline: number;
  readonly signal?: AbortSignal;
  readonly gitLayouts?: readonly Readonly<{ marker: string; gitdir: string; common: string }>[];
  readonly requiredPaths?: readonly string[];
  /** Named targets outside the project. The folders among them share a small entry limit of their own. */
  readonly namedReads?: readonly string[];
}

const MXC_NAMED_READ_LIMIT = 1_000;

export class MxcProtectedReadCoverageError extends Error {
  constructor(cause: unknown) {
    super(`Incomplete protected read coverage: ${errorMessage(cause)}`, { cause });
  }
}

function scanProtectedReadRows(
  grants: readonly AdmittedObligation[], masks: readonly AdmittedObligation[], spend: () => void,
  gitLayouts: NonNullable<MxcProtectedReadScan["gitLayouts"]>, list: (directory: string) => Iterable<MxcDirectoryEntry>,
): { readonly denies: readonly AdmittedObligation[]; readonly classes: ReadonlyMap<string, string> } {
  const matchSensitive = createSensitivePathMatcher("read", undefined, path => path, { inspectKeyMaterial: false });
  const controls = [...SANDBOX_LOADER_ENTRIES, ...SANDBOX_NAMED_ENTRIES];
  const gitControls: readonly string[] = [...GIT_CONTROL_ENTRIES, "info/attributes", "ave.id", "ave-pins"];
  const classes = new Map<string, string>();
  const knownMarkers = new Set(gitLayouts.map(layout => {
    spend();
    return foldPath(layout.marker);
  }));
  const seen = new Map<string, { readonly path: string; readonly kind: "file" | "directory" }>();
  const contexts = new Set<string>();
  const coveredByMask = (path: string): boolean => masks.some(mask => isWindowsPathAtOrUnder(path, mask.target)
    && !grants.some(grant => strictlyUnder(grant.target, mask.target) && isWindowsPathAtOrUnder(path, grant.target)));
  const visit = (path: string, kind: MxcDirectoryEntry["kind"]): boolean => {
    if (coveredByMask(path)) return false;
    if (kind === "link" || kind === "reparse-directory") throw new Error("Unverified link or reparse entry in readable reach");
    const key = foldPath(path);
    const normalized = `/${key.replaceAll("\\", "/")}/`;
    const name = winPath.basename(path).toLowerCase();
    const prior = seen.get(key);
    if (prior !== undefined && (prior.kind !== kind || prior.path !== path)) throw new Error("Conflicting directory entry spellings");
    if (prior === undefined) {
      spend();
      const stats = localFs.lstat(admitLocalPath(path));
      if (stats === undefined || (kind === "directory" ? !stats.isDirectory() : !stats.isFile())) {
        throw new Error("Listed entry changed");
      }
      if (kind === "file" && stats.nlink !== 1) throw new Error("File link equivalence is unverified");
      if (kind === "file" && name === ".git" && !knownMarkers.has(key)) throw new Error("Git marker routing is unverified");
      seen.set(key, { path, kind });
      const matched = matchSensitive(path) ?? protectedControlEntryFor(path, value => value)
        ?? controls.find(entry => normalized.includes(`/${entry}/`));
      if (matched !== undefined) classes.set(path, matched);
      if (name === "head" && kind === "file") contexts.add(winPath.dirname(path));
    }
    // One deny row covers a matched folder. A readable hard link to a file below it still refuses by its link count.
    return kind === "directory" && !classes.has(path);
  };
  for (const grant of grants) {
    spend();
    if (grant.kind === "missing") throw new Error("Unverified vacant read grant");
    visit(grant.target, grant.kind === "dir" ? "directory" : "file");
  }
  expandPatternDenies([], [], () => true, list, true, undefined, {
    roots: grants.filter(grant => grant.kind === "dir" && !coveredByMask(grant.target)).map(grant => grant.target),
    spend,
    visit: (directory, entry) => visit(winPath.join(directory, entry.name), entry.kind),
  });
  // A bare store is recognized by its layout. Individually admitted linked stores carry the same local control names.
  const kindAt = (root: string, entry: string) => seen.get(foldPath(winPath.join(root, entry)))?.kind;
  const directories = new Set([...gitLayouts.flatMap(layout => [layout.gitdir, layout.common]),
    ...[...contexts].filter(root => SANDBOX_BARE_REPOSITORY_ENTRIES.every(entry =>
      kindAt(root, entry) === (entry === "objects" || entry === "refs" ? "directory" : "file")))]);
  for (const root of directories) {
    for (const entry of gitControls) {
      spend();
      const match = seen.get(foldPath(winPath.join(root, entry)));
      if (match !== undefined) classes.set(match.path, `git-control:${entry}`);
    }
  }
  const matched = admitMxcObligationRows([...classes.keys()].sort().map(path => {
    spend();
    return { spelling: { path, literal: true }, polarity: { effect: "deny", access: "read" }, source: "protected-launch-read" };
  }));
  requireEnforceable(matched);
  const denies = consumeObligations(matched, "mxc-launch");
  if (denies.length !== classes.size || denies.some(deny => deny.kind === "missing" || !classes.has(deny.target))) {
    throw new Error("Protected entry changed during policy assembly");
  }
  return { denies, classes };
}

/** The rows a model asks a container policy for, as one text to compare. */
export function mxcPolicyQuestion(model: PolicyModel): string {
  const { rows, patterns, userPatterns, required, otherWriteDenies, ownWorktreeConfigs } = obligationRowsOf(model);
  return JSON.stringify([rows, patterns, userPatterns, [...required], [...otherWriteDenies], [...ownWorktreeConfigs]]);
}

export function rankMxcFilesystem(
  model: PolicyModel,
  retainPaths?: (paths: readonly MxcRankedPath[]) => void,
  discoveryOrScan?: MxcGitDiscoveryScope | MxcProtectedReadScan,
  protectedReadScan?: MxcProtectedReadScan,
  matchedFolders: readonly MxcMatchedFolder[] = [],
  record?: MxcPolicyRecord,
): MxcFilesystemGrants {
  const gitDiscovery = discoveryOrScan !== undefined && "project" in discoveryOrScan ? discoveryOrScan : undefined;
  const scan = discoveryOrScan !== undefined && "deadline" in discoveryOrScan ? discoveryOrScan : protectedReadScan;
  return withLocalityDecision(() => {
    const { patterns, userPatterns, required, otherWriteDenies, ownWorktreeConfigs, rows } = obligationRowsOf(model);
    const measured = gitDiscovery === undefined ? undefined : measureMxcGitMarkers(gitDiscovery);
    record?.ask(mxcPolicyQuestion(model));
    record?.observeMarkers(measured?.present ?? []);
    // The scan judges each file by itself, such as its link count, which no folder shows.
    if (scan !== undefined) record?.leaveUnchecked("protected read scan");
    const markers = measured?.markers ?? [];
    const discoveryRows = markers.map(({ path }): ObligationRow => ({
      spelling: { path, literal: true }, polarity: { effect: "deny", access: "write" }, source: "git-discovery",
    }));
    const protectedMarkerDenies = (measured?.protectedMarkers ?? []).map((path): ObligationRow => ({
      spelling: { path, literal: true }, polarity: { effect: "deny", access: "read" }, source: "protected-launch-read",
    }));
    const admitted = admitMxcObligationRows([...rows, ...discoveryRows, ...protectedMarkerDenies]);
    record?.admit(admitted);
    const discovery = new Map(admitted.admitted.filter(entry => entry.origin.source === "git-discovery")
      .map(entry => [windowsPathKey(entry.target), entry]));
    for (const marker of markers) {
      const entry = discovery.get(windowsPathKey(marker.path));
      if (entry === undefined || entry.parent === null || windowsObjectKey(entry.parent) !== marker.parentIdentity
        || (marker.vacant && windowsPathKey(entry.anchorTarget) !== windowsPathKey(marker.parent))
        || marker.vacant !== (entry.kind === "missing")) throw gitDiscoveryParentRefused(marker.path);
    }
    if (scan === undefined) {
      return rankAdmittedMxcFilesystem(admitted, patterns, userPatterns, required, otherWriteDenies, ownWorktreeConfigs, retainPaths, gitDiscovery,
        undefined, undefined, undefined, undefined, matchedFolders, record);
    }
    try {
      scan.signal?.throwIfAborted();
      let visited = 0;
      const assertWithinDeadline = (): void => {
        if (performance.now() >= scan.deadline) throw new Error("Protected read walk exceeded its deadline");
        scan.signal?.throwIfAborted();
      };
      const spend = (): void => {
        if (++visited > MXC_PATTERN_WALK_LIMIT) throw new Error("Protected read walk exceeds the entry ceiling");
        assertWithinDeadline();
      };
      const ranked = rankAdmittedMxcFilesystem(admitted, patterns, userPatterns, required, otherWriteDenies, ownWorktreeConfigs,
        retainPaths, gitDiscovery, spend, scan.gitLayouts, scan.requiredPaths, scan.namedReads);
      assertWithinDeadline();
      return ranked;
    } catch (error) {
      throw new MxcProtectedReadCoverageError(error);
    }
  });
}

/** The model's literal rows admitted for one container launch; pattern denies are admitted when the launch is ranked. */
export function admitMxcFilesystem(model: PolicyModel): ObligationSet {
  return withLocalityDecision(() => admitMxcObligationRows(obligationRowsOf(model).rows));
}

function admitMxcObligationRows(rows: readonly ObligationRow[]): ObligationSet {
  return admitObligations({ purpose: "mxc-launch", principal: "mxc", rows });
}

function rankAdmittedMxcFilesystem(
  set: ObligationSet, requestedPatterns: readonly string[], userPatterns: readonly string[], required: ReadonlySet<string>,
  otherWriteDenies: ReadonlySet<string>,
  ownWorktreeConfigs: ReadonlySet<string>,
  retainPaths?: (paths: readonly MxcRankedPath[]) => void,
  gitDiscovery?: MxcGitDiscoveryScope,
  spend?: () => void,
  gitLayouts: NonNullable<MxcProtectedReadScan["gitLayouts"]> = [],
  requiredPaths: readonly string[] = [],
  namedReads: readonly string[] = [],
  matchedFolders: readonly MxcMatchedFolder[] = [],
  record?: MxcPolicyRecord,
): MxcFilesystemGrants {
  requireEnforceable(set);
  if (set.scope.principal !== "mxc") throw new TypeError("Filesystem obligations were issued for another principal");
  const entries = consumeObligations(set, "mxc-launch");
  const allReadDenies = entries.filter(entry => entry.polarity.effect === "deny" && entry.polarity.access === "read");
  const writeDenies = entries.filter(entry => entry.polarity.effect === "deny" && entry.polarity.access === "write");
  const floor = allReadDenies.filter(entry => entry.origin.source === "floor");
  const within = (outer: AdmittedObligation, inner: AdmittedObligation) => obligationWithin(outer, inner)
    && isWindowsPathAtOrUnder(inner.target, outer.target);
  const inside = (outer: AdmittedObligation, inner: AdmittedObligation) => within(outer, inner)
    && foldPath(outer.target) !== foldPath(inner.target);
  const requestedPierces = entries.filter(entry => entry.polarity.access === "lookup" && entry.origin.source === "per-command" && entry.kind !== "missing");
  const sessionRoot = requestedPierces.length > 0 ? sessionStorePath() : undefined;
  const pierces = requestedPierces.filter(entry => sessionRoot === undefined || !isWindowsPathAtOrUnder(entry.target, sessionRoot));
  for (const pierce of pierces) {
    const rule = allReadDenies.find(deny => (deny.origin.source === "settings" || deny.origin.source === "saved-system-file") && within(deny, pierce));
    if (rule !== undefined) throw userDenyCoversPierce(rule.origin.row, pierce.origin.row);
  }
  const baseAllows = entries.filter(entry => entry.polarity.effect === "allow" && entry.polarity.access !== "lookup" && entry.kind !== "missing"
    && !allReadDenies.some(deny => within(deny, entry) && deny.origin.source !== "read-mask"
      && !(deny.origin.source === "floor" && entry.polarity.access === "read"
        && pierces.some(pierce => within(deny, pierce) && within(pierce, entry)))));
  // Remove an exact product floor row only when the read grant takes its place.
  const lifted = floor.filter(deny => pierces.some(pierce => within(deny, pierce) && !inside(deny, pierce))
    && baseAllows.some(grant => grant.polarity.access === "read" && within(deny, grant) && !inside(deny, grant)));
  const readDenies = allReadDenies.filter(deny => !lifted.includes(deny)
    && !(deny.origin.source === "read-mask" && baseAllows.some(grant => within(deny, grant) && !inside(deny, grant))));
  const vacantWriteDenies = new Set(gitDiscovery?.vacantWriteDenies.map(windowsPathKey));
  const independentWriteDenies = new Set(gitDiscovery?.independentWriteDenies.map(path => windowsPathKey(expandMxcPolicyPath(path))));
  const markerReads = writeDenies.filter(entry => entry.origin.source === "git-discovery"
    && !readDenies.some(deny => within(deny, entry) && (deny.origin.source !== "read-mask"
      || !baseAllows.some(grant => inside(deny, grant) && within(grant, entry))))
    && !writeDenies.some(deny => deny.origin.source !== "git-discovery" && within(deny, entry)
      && (inside(deny, entry) || independentWriteDenies.has(windowsPathKey(deny.origin.row))
        || (entry.kind === "missing" && !vacantWriteDenies.has(windowsPathKey(deny.origin.row)))))
    && !requestedPatterns.some(pattern => userPatternCovers(normalizedPatternSpelling(pattern), entry.target)));
  const vacantMarker = markerReads.find(entry => entry.kind === "missing");
  // A vacant read-only row reads as missing and blocks creation with an existing parent and a supporting runtime (microsoft/mxc#1555, KB5132057).
  if (vacantMarker !== undefined && !hostSupportsVacantGitRows()) {
    throw new Error(t("sandboxPolicy.windowsGitDiscoveryUnsupported"));
  }
  for (const entry of markerReads) {
    const unrepresentable = readDenies.find(deny => inside(entry, deny) && deny.kind === "missing"
      && (entry.kind === "missing" || windowsPathKey(deny.anchorTarget) !== windowsPathKey(winPath.dirname(deny.target))));
    if (unrepresentable !== undefined) throw new Error(t("sandboxPolicy.windowsProtectedWriteRefused", { path: unrepresentable.target }));
  }
  const discoveryReach = [...baseAllows, ...markerReads];
  const strictLister = (): ((directory: string) => Iterable<MxcDirectoryEntry>) => {
    let named = 0;
    return directory => {
      const entries = listMxcPatternDirectory(directory, true);
      if (!namedReads.some(path => isWindowsPathAtOrUnder(directory, path))
        || baseAllows.some(grant => grant.polarity.access === "write" && isWindowsPathAtOrUnder(directory, grant.target))) return entries;
      return (function* () {
        for (const entry of entries) {
          if (++named > MXC_NAMED_READ_LIMIT) throw new Error(`The named folder holds more than ${MXC_NAMED_READ_LIMIT} entries`);
          yield entry;
        }
      })();
    };
  };
  const listForPatterns = spend === undefined ? (directory: string) => listMxcPatternDirectory(directory, false, record) : strictLister();
  let patterns: CanonicalPatternDeny[] = [];
  let patternOutcomes: ReadonlyMap<string, PatternOutcome> = new Map();
  const patternDenies = requestedPatterns.length === 0 ? [] : withLocalityDecision(() => {
    patterns = canonicalPatternSpellings(requestedPatterns, discoveryReach, baseAllows, record);
    for (const { requested, pattern } of patterns) {
      if (!userPatterns.includes(requested)) continue;
      const pierce = pierces.find(entry => userPatternCovers(pattern, entry.target));
      if (pierce !== undefined) throw userDenyCoversPierce(requested, pierce.origin.row);
    }
    const rules: MxcRule[] = [
      ...baseAllows.map(entry => ({ path: entry.target, kind: entry.polarity.access === "write" ? "readwrite" as const : "readonly" as const })),
      ...markerReads.filter(entry => entry.kind !== "missing").map(entry => ({ path: entry.target, kind: "readonly" as const })),
      ...readDenies.filter(deny => discoveryReach.some(grant => inside(grant, deny))).map(entry => ({ path: entry.target, kind: "deny" as const })),
    ];
    // Native admission identifies physical files even when the runtime presents an archive as a virtual directory.
    const fileGrants = new Map(discoveryReach.filter(entry => entry.kind === "file").map(entry => [entry.target, entry.anchor]));
    const { matches, outcomes } = expandPatternDenies(patterns, rules, path => {
      const route = admitLocalRoute(path, { projectMissing: true });
      // Roots are admitted final paths: one that now follows a link changed during the walk.
      if (route.followedLink) throw new Error("A pattern deny root changed while expanding a read deny");
      return localFs.lstat(route.verdict) !== undefined;
    }, directory => {
      const admitted = fileGrants.get(directory);
      if (admitted !== undefined) {
        try {
          const route = admitLocalRoute(directory);
          if (!route.followedLink) {
            const [current] = pinWindowsPaths([route.verdict.path]);
            if (current?.exists === true && !current.directory && admitWindowsReparse(current) === true
              && current.volumeSerial === admitted.volumeSerial && current.fileId === admitted.fileId) return undefined;
          }
        } catch {
          // Without a fresh identity match, use the usual directory checks.
        }
      }
      return listForPatterns(directory);
    }, true,
    path => {
      spend?.();
      return localFs.lstat(admitLocalRoute(path, { projectMissing: true }).verdict) !== undefined;
    }, spend === undefined ? undefined : { spend },
    matchedFolders.filter(known => requestedPatterns.every(pattern => known.patterns.includes(pattern))));
    patternOutcomes = outcomes;
    const matched = admitObligations({ purpose: "mxc-launch", principal: "mxc", rows: matches.map(path => ({
      spelling: { path, literal: true }, polarity: { effect: "deny", access: "read" }, source: "settings",
    })) });
    requireEnforceable(matched);
    record?.admit(matched);
    return consumeObligations(matched, "mxc-launch").filter(deny => deny.kind !== "missing");
  });
  const allows = baseAllows.filter(grant => !patternDenies.some(deny => within(deny, grant)));
  let writes = allows.filter(entry => entry.polarity.access === "write" && !writeDenies.some(deny => within(deny, entry)));
  const heldMarkers = markerReads.filter(entry => !patternDenies.some(deny => within(deny, entry)));
  let reads = [...allows.filter(entry => !writes.includes(entry)), ...heldMarkers];
  const activeReadDenies = [...readDenies.filter(deny => allows.some(grant => inside(grant, deny))), ...patternDenies];
  const denied = [...activeReadDenies, ...readDenies.filter(deny => deny.origin.source === "saved-system-file" && deny.kind === "file" && !activeReadDenies.includes(deny))];
  const heldAbsent = heldMarkers.filter(entry => entry.kind === "missing" && writes.some(grant => inside(grant, entry)));
  const markerKeys = new Set(heldMarkers.map(entry => windowsPathKey(entry.target)));
  // By object: another row may spell the same name through a link.
  const ownConfigs = new Set(writeDenies.filter(entry => ownWorktreeConfigs.has(foldPath(entry.origin.row))).map(entry => windowsPathKey(entry.target)));
  for (const deny of writeDenies) {
    if (markerKeys.has(windowsPathKey(deny.target))) continue;
    if (!writes.some(grant => inside(grant, deny))) continue;
    const denyDepth = Math.max(-1, ...activeReadDenies.filter(read => within(read, deny)).map(read => read.chain.length));
    const grantDepth = Math.max(-1, ...allows.filter(grant => within(grant, deny)).map(grant => grant.chain.length));
    if (deny.kind === "missing" && denyDepth < grantDepth
      && absentHeldName(deny.target, foldPath(winPath.dirname(deny.target)) === foldPath(deny.anchorTarget),
        ownConfigs.has(windowsPathKey(deny.target)))) {
      reads.push(deny);
      heldAbsent.push(deny);
    }
    else if (deny.kind === "missing" || denyDepth >= grantDepth) denied.push(deny);
    else reads.push(deny);
  }
  for (const deny of readDenies) {
    if (!denied.includes(deny) && reads.some(grant => inside(grant, deny))) denied.push(deny);
  }
  // Discovery rows held for vacancy block creation. Pattern reach includes them, but the object walk does not. The same goes for the
  // absent names held above: there is no content to scan, and a name that appears is found through its folder, stays under the deny on `.git`, or meets its watch.
  const protectedReads = spend === undefined ? undefined : scanProtectedReadRows(
    [...writes, ...reads].filter(entry => (entry.origin.source !== "git-discovery" || entry.kind !== "missing") && !heldAbsent.includes(entry)),
    denied, spend, gitLayouts, strictLister(),
  );
  const coveredVacantMarkers = new Set<AdmittedObligation>();
  if (protectedReads !== undefined) {
    if (protectedReads.denies.some(deny => requiredPaths.some(path => isWindowsPathAtOrUnder(path, deny.target)))) {
      throw new Error("Protected read deny covers a required launch path");
    }
    const survives = (grant: AdmittedObligation): boolean => !protectedReads.denies.some(deny => {
      if (obligationWithin(deny, grant) && !isWindowsPathAtOrUnder(grant.target, deny.target)) {
        throw new Error("Protected object is reachable through another grant spelling");
      }
      return isWindowsPathAtOrUnder(grant.target, deny.target);
    });
    writes = writes.filter(survives);
    reads = reads.filter(grant => {
      if (survives(grant)) return true;
      if (grant.origin.source === "git-discovery" && grant.kind === "missing") {
        if (protectedReads.denies.some(deny => foldPath(deny.target) === foldPath(grant.target))) {
          throw gitDiscoveryParentRefused(grant.target);
        }
        // The existing ancestor's deny blocks creation too. An exact read row would reopen it.
        coveredVacantMarkers.add(grant);
      }
      return false;
    });
    denied.push(...protectedReads.denies);
  }
  const firstMissingOf = (deny: AdmittedObligation): string =>
    winPath.join(deny.anchorTarget, winPath.relative(deny.anchorTarget, deny.target).split("\\")[0] ?? "");
  const inexact = (deny: AdmittedObligation): boolean => deny.kind === "missing" && writes.some(grant => inside(grant, deny))
    && foldPath(firstMissingOf(deny)) !== foldPath(deny.target);
  const missingCarriers = new Set(denied.filter(deny => deny.polarity.access === "write" && required.has(deny.origin.row) && inexact(deny))
    .map(deny => foldPath(firstMissingOf(deny))));
  const watched: AdmittedObligation[] = [];
  const deniedPaths = denied.flatMap(deny => {
    if (!inexact(deny)) return { path: deny.target, obligation: deny };
    const firstMissing = firstMissingOf(deny);
    // A missing parent cannot carry an exact deny, and a deny on the parent would take its other children: a protected name is
    // watched, and any other deny there refuses the launch.
    if (missingCarriers.has(foldPath(firstMissing))) {
      // A separately declared deny can cover the carrier at its own path.
      if (!allows.some(grant => isWindowsPathAtOrUnder(grant.target, firstMissing)) && denied.some(parent =>
        parent.kind === "missing" && foldPath(parent.target) === foldPath(firstMissing)
        && parent.anchor.volumeSerial === deny.anchor.volumeSerial && parent.anchor.fileId === deny.anchor.fileId)) return [];
      if (deny.polarity.access !== "write" || !required.has(deny.origin.row)
        || writes.some(grant => isWindowsPathAtOrUnder(deny.target, grant.target) && !isPinnedWatchedAncestor(grant, deny))) {
        throw new Error(t("sandboxPolicy.windowsProtectedWriteRefused", { path: deny.origin.row }));
      }
      watched.push(deny);
      return [];
    }
    if ([...writes, ...reads].some(grant => foldPath(firstMissing) === foldPath(grant.target))
      || !writes.some(grant => strictlyUnder(firstMissing, grant.target))) {
      throw new Error("Windows sandbox policy cannot raise missing deny within a writable grant");
    }
    return { path: firstMissing, obligation: deny };
  });
  const raised = deniedPaths.map(({ path }) => path);
  const readwrite = dedupe(writes.map(entry => entry.target)).map(withoutTrailingSeparator);
  // A ceilinged marker in a writable tree still needs the host tripwire even when its exact deny blocks child creation.
  const deniedVacantMarkers = activeReadDenies.filter(deny => deny.origin.source === "protected-launch-read" && deny.kind === "missing"
    && foldPath(deny.anchorTarget) === foldPath(winPath.dirname(deny.target)) && writes.some(grant => inside(grant, deny)));
  const watchedRows = [...watched, ...heldAbsent, ...deniedVacantMarkers].map(deny => ({ path: deny.target, anchor: deny.anchorTarget,
    volumeSerial: deny.anchor.volumeSerial, fileId: deny.anchor.fileId }));
  const coveredVacantPaths = new Set([...coveredVacantMarkers, ...deniedVacantMarkers].map(marker => foldPath(marker.target)));
  const seenWatches = new Set<string>();
  const deniedPathsByName = dedupe(raised);
  const isDenied = indexMxcPaths(deniedPathsByName);
  const retainedWatches = watchedRows.filter(row => {
    const key = foldPath(row.path);
    if (seenWatches.has(key)) return false;
    seenWatches.add(key);
    return coveredVacantPaths.has(key) || !isDenied(row.path);
  });
  const result: MxcFilesystemGrants = {
    readwrite,
    readonly: dedupe(reads.map(entry => entry.target)).filter(path => !readwrite.some(write => foldPath(write) === foldPath(path))).map(withoutTrailingSeparator),
    denied: deniedPathsByName.filter((path, index) =>
      !isDenied(path, (parent, parentIndex) => parentIndex !== index
        && !allows.some(grant => strictlyUnder(grant.target, parent) && isWindowsPathAtOrUnder(path, grant.target)))).map(withoutTrailingSeparator),
    ...(retainedWatches.length > 0 ? { watched: retainedWatches } : {}),
  };
  const exceptions: MxcDenyException[] = [
    ...lifted.flatMap(deny => baseAllows.filter(grant => grant.polarity.access === "read" && within(deny, grant) && !inside(deny, grant))
      .map(grant => ({ reason: "lifted-floor" as const, row: deny.origin.row, grant: grant.origin.row }))),
    ...allReadDenies.filter(deny => deny.origin.source === "read-mask" && !readDenies.includes(deny))
      .flatMap(deny => baseAllows.filter(grant => within(deny, grant) && !inside(deny, grant))
        .map(grant => ({ reason: "read-mask-carve-out" as const, row: deny.origin.row, grant: grant.origin.row }))),
  ];
  for (const marker of heldMarkers) {
    const heldReadOnly = result.readonly.some(path => windowsPathKey(path) === windowsPathKey(marker.target))
      && !result.denied.some(path => isWindowsPathAtOrUnder(marker.target, path)
        && !baseAllows.some(grant => strictlyUnder(grant.target, path) && within(grant, marker)));
    const heldByProtectedDeny = coveredVacantMarkers.has(marker)
      && result.denied.some(path => isWindowsPathAtOrUnder(marker.target, path));
    if ((!heldReadOnly && !heldByProtectedDeny) || result.readwrite.some(path => isWindowsPathAtOrUnder(path, marker.target))) {
      throw new Error(t("sandboxPolicy.windowsProtectedWriteRefused", { path: marker.target }));
    }
  }
  assertMxcDenyOutcomes({ denies: [...allReadDenies, ...writeDenies, ...patternDenies, ...(protectedReads?.denies ?? [])], exceptions, patterns,
    outcomes: patternOutcomes, reachable: discoveryReach, reach: allows, result });
  if (retainPaths !== undefined) {
    const emitted = new Set([...result.readwrite, ...result.readonly, ...result.denied].map(foldPath));
    retainPaths([...writes.map(obligation => ({ path: obligation.target, obligation })),
      ...reads.map(obligation => ({ path: obligation.target, obligation })), ...deniedPaths.map(entry => (
        entry.obligation.polarity.access === "write" && required.has(entry.obligation.origin.row)
          && !otherWriteDenies.has(foldPath(entry.obligation.origin.row))
          ? { ...entry, requiredWriteDeny: true as const } : entry
      ))]
      .filter(({ path }) => emitted.has(foldPath(path)))
      .concat([...coveredVacantMarkers].map(obligation => ({ path: obligation.target, obligation }))));
  }
  if (process.platform === "win32") {
    const identities = allows.map(entry => [entry.target, entry.identity]);
    rankedGrantIdentities.set(result, JSON.stringify(protectedReads === undefined ? identities : [identities,
      protectedReads.denies.map(entry => [entry.target, entry.identity, entry.changeTime, protectedReads.classes.get(entry.target)])]));
  }
  return result;
}

// A deny row on an absent name refuses reads of it too, and git warns on every command that its alternates file is unreadable.
// Measured on the current container runtime, for an absent alternates name directly under an existing objects\info: a read-only
// row answers reads with not-found and blocks creating the name by Set-Content, rename, copy and hard link, and the folder
// stays writable. The row is also watched: that is the fail-closed backstop if the runtime changes, so a created name ends the
// run in a quarantine violation.
// Git also stops on an unreadable config.worktree when extensions.worktreeConfig is on. That file can name programs git runs,
// so it is held this way only on a runtime proven to block creating it; elsewhere it stays denied.
// Only the launch's own: git run in its checkouts does not read another worktree's file, and each watched row costs an identity
// read per command and ends the run when its folder is removed meanwhile.
function absentHeldName(target: string, parentExists: boolean, ownWorktreeConfig: boolean): boolean {
  if (!parentExists) return false;
  if (ownWorktreeConfig && /^config\.worktree$/iu.test(winPath.basename(target))) return hostSupportsVacantGitRows();
  const parent = winPath.dirname(target);
  return /^(?:http-)?alternates$/iu.test(winPath.basename(target))
    && /^info$/iu.test(winPath.basename(parent)) && /^objects$/iu.test(winPath.basename(winPath.dirname(parent)));
}

// The MXC one-shot request Ave launches. Only the fields Ave sets.
/** The child reaches its invocation's proxy on loopback, or nothing at all. */
type MxcRequestNetwork = {
  readonly network: {
    readonly egress: { readonly default: "deny" };
    readonly ingress: { readonly default: "allow"; readonly hostLoopback: "allow" };
  };
  readonly runtimeConfig: { readonly networkProxy: string };
} | {
  readonly network: {
    readonly egress: { readonly default: "deny" };
    readonly ingress: { readonly default: "deny"; readonly hostLoopback: "deny" };
  };
  readonly runtimeConfig?: never;
};

export type MxcContainerRequest = MxcRequestNetwork & {
  readonly version: typeof MXC_CONFIG_SCHEMA_VERSION;
  readonly containment: "processcontainer";
  readonly process: {
    readonly commandLine: string;
    readonly cwd: string;
    readonly env: readonly string[];
    readonly inheritDefaultEnv: false;
    readonly timeout: number;
  };
  readonly filesystem: {
    readonly readwritePaths: readonly string[];
    readonly readonlyPaths: readonly string[];
    readonly deniedPaths: readonly string[];
  };
  readonly ui: { readonly disable: false; readonly clipboard: "none"; readonly injection: false };
};

export interface MxcShellRequestInput {
  readonly commandLine: string;
  readonly cwd: string;
  readonly grants: MxcFilesystemGrants;
  // The child's whole environment. Proxy and Git discovery variables are set from launch policy.
  readonly env: Readonly<Record<string, string>>;
  readonly gitDiscovery?: { readonly ceiling: string | undefined };
  // `http://127.0.0.1:<port>` of this invocation's own listener. `undefined` asks for no network at all.
  readonly proxyUrl: string | undefined;
  // MXC's own timeout, a backstop behind the host's lifetime watch.
  readonly timeoutMs: number;
}

// Variables MXC derives from `runtimeConfig.networkProxy`; a caller value would contradict it.
const PROXY_ENV_KEYS = new Set(["http_proxy", "https_proxy", "all_proxy", "no_proxy", "ftp_proxy"]);
const GIT_DISCOVERY_ENV_KEYS = new Set([
  "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_DISCOVERY_ACROSS_FILESYSTEM", "GIT_CEILING_DIRECTORIES",
]);
// MXC refuses a caller-owned environment block without these (schema.md, "Environment").
const REQUIRED_ENV_KEYS = ["SYSTEMROOT", "LOCALAPPDATA"] as const;

// Never inherit host env or permit ACL-mutating fallback. Request default-deny egress and scope the proxy endpoint to one listener. GUI support is needed by shell runtimes but permits spoofed windows, which are never trusted; clipboard/input injection stay closed. Proxy mode forces ingress capability, so host firewall controls inbound reachability.
export function buildMxcShellRequest(input: MxcShellRequestInput): MxcContainerRequest {
  if (input.proxyUrl !== undefined && !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(input.proxyUrl)) {
    throw new Error(`MXC proxy must be an http://127.0.0.1:<port> URL, got ${input.proxyUrl}`);
  }
  const grants = [...input.grants.readwrite, ...input.grants.readonly];
  if (!grants.some((grant) => isWindowsPathAtOrUnder(input.cwd, grant))) {
    throw new Error("MXC working directory must lie inside a granted path");
  }
  const env: string[] = [];
  const present = new Set<string>();
  for (const [key, value] of Object.entries(input.env)) {
    const canonicalKey = key.toUpperCase();
    if (key.length === 0 || key.includes("=") || PROXY_ENV_KEYS.has(key.toLowerCase())
      || GIT_DISCOVERY_ENV_KEYS.has(canonicalKey)) continue;
    env.push(`${key}=${value}`);
    present.add(canonicalKey);
  }
  if (input.gitDiscovery !== undefined) {
    const { ceiling } = input.gitDiscovery;
    assertMxcGitDiscoveryCeiling(ceiling);
    env.push(`GIT_CEILING_DIRECTORIES=${ceiling}`);
  }
  const missing = REQUIRED_ENV_KEYS.filter((key) => !present.has(key));
  if (missing.length > 0) throw new Error(`MXC environment is missing ${missing.join(", ")}`);
  return {
    version: MXC_CONFIG_SCHEMA_VERSION,
    containment: "processcontainer",
    process: {
      commandLine: input.commandLine,
      cwd: winPath.normalize(input.cwd),
      env,
      inheritDefaultEnv: false,
      timeout: Math.max(1, Math.ceil(input.timeoutMs)),
    },
    filesystem: {
      readwritePaths: [...input.grants.readwrite],
      readonlyPaths: [...input.grants.readonly],
      deniedPaths: [...input.grants.denied],
    },
    ...(input.proxyUrl === undefined
      ? { network: { egress: { default: "deny" }, ingress: { default: "deny", hostLoopback: "deny" } } }
      : {
        network: { egress: { default: "deny" }, ingress: { default: "allow", hostLoopback: "allow" } },
        runtimeConfig: { networkProxy: input.proxyUrl },
      }),
    ui: { disable: false, clipboard: "none", injection: false },
  };
}

export const MXC_REQUEST_CHARACTER_LIMIT = 1024 * 1024;

function policyTooLarge(length: number, limit: number, cause?: unknown): Error {
  return new Error(`Windows sandbox policy is too large: ${length} characters, limit ${limit}`, { cause });
}

function serializeMxcRequest(request: MxcContainerRequest): string {
  const json = JSON.stringify(request);
  if (json.length > MXC_REQUEST_CHARACTER_LIMIT) throw policyTooLarge(json.length, MXC_REQUEST_CHARACTER_LIMIT);
  return json;
}

function base64RequestArgs(json: string): string[] {
  return ["--config-base64", Buffer.from(json, "utf8").toString("base64")];
}

// Probes remain inline and fail before spawn if their complete command line cannot fit.
export function mxcRequestArgs(request: MxcContainerRequest, launcher: string, prefix: readonly string[] = []): string[] {
  const args = base64RequestArgs(serializeMxcRequest(request));
  const length = windowsCommandLineLength(launcher, [...prefix, ...args]);
  if (length + WINDOWS_COMMAND_LINE_MARGIN >= WINDOWS_COMMAND_LINE_LIMIT) {
    throw policyTooLarge(length, WINDOWS_COMMAND_LINE_LIMIT - WINDOWS_COMMAND_LINE_MARGIN - 1);
  }
  return args;
}

export function selectMxcEnclosingRequest(baseline: MxcContainerRequest, candidate: MxcContainerRequest): MxcContainerRequest {
  return JSON.stringify(candidate).length <= MXC_REQUEST_CHARACTER_LIMIT ? candidate : baseline;
}

export interface MxcRequestTransport {
  readonly args: readonly string[];
  bindChild(child: ChildProcess): void;
  bindHeldPolicy?(launcher: ChildProcess, readerPid: number, onFailure: () => void): Promise<void>;
  release(): Promise<void>;
}

export async function openMxcRequestTransport(request: MxcContainerRequest, launcher: string,
  options?: Parameters<typeof openMxcPolicyPipe>[2]): Promise<MxcRequestTransport> {
  const json = serializeMxcRequest(request);
  const inline = base64RequestArgs(json);
  const length = windowsCommandLineLength(launcher, inline);
  if (length + WINDOWS_COMMAND_LINE_MARGIN < WINDOWS_COMMAND_LINE_LIMIT) {
    return { args: inline, bindChild: () => {}, release: async () => {} };
  }
  const limit = WINDOWS_COMMAND_LINE_LIMIT - WINDOWS_COMMAND_LINE_MARGIN - 1;
  const pipe = String.raw`\\.\pipe\ave-mxc-${randomBytes(16).toString("hex")}`;
  const args = ["--config", pipe];
  if (windowsCommandLineLength(launcher, args) + WINDOWS_COMMAND_LINE_MARGIN >= WINDOWS_COMMAND_LINE_LIMIT) {
    throw policyTooLarge(length, limit);
  }
  try {
    const bytes = Buffer.from(json, "utf8");
    const delivery = options ? await openMxcPolicyPipe(bytes, pipe, options) : await openMxcPolicyPipe(bytes, pipe);
    return { args, ...delivery };
  } catch (error) {
    // The cause is read only by whoever reports the failure, after its resources are released.
    throw new Error("Windows sandbox policy pipe could not be opened", { cause: error });
  }
}

// The file-system provider can start at the system drive root even when Windows starts the process in the requested directory.
export function powerShellMxcCommandLine(systemRoot: string, command: string, cwd: string): string {
  const directory = Buffer.from(winPath.normalize(cwd), "utf16le").toString("base64");
  const establishDirectory = [
    "try { & {",
    `$directory = [System.Text.Encoding]::Unicode.GetString([System.Convert]::FromBase64String('${directory}'));`,
    "function Test-RequestedLocation([string] $location) {",
    "[string]::Equals($location.TrimEnd('\\'), $directory.TrimEnd('\\'), [System.StringComparison]::OrdinalIgnoreCase)",
    "};",
    "$entries = [System.IO.Directory]::EnumerateFileSystemEntries($directory).GetEnumerator();",
    "try { [void] $entries.MoveNext() } finally { $entries.Dispose() };",
    "if (-not (Test-RequestedLocation ([System.Environment]::CurrentDirectory))) { [System.IO.Directory]::SetCurrentDirectory($directory) };",
    // Set the verified leaf on its drive without the provider walking the masked ancestors.
    "if (-not (Test-RequestedLocation $ExecutionContext.SessionState.Path.CurrentLocation.Path)) {",
    "$root = [System.IO.Path]::GetPathRoot($directory);",
    "[void] $ExecutionContext.SessionState.Path.SetLocation($root);",
    "$ExecutionContext.SessionState.Drive.Current.CurrentLocation = $directory.Substring($root.Length);",
    "Microsoft.PowerShell.Core\\Import-Module -Name ([System.IO.Path]::Combine($PSHOME, 'Modules', 'Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Utility.psd1')) -ErrorAction Stop;",
    "Microsoft.PowerShell.Utility\\Set-Variable -Scope Global -Name PWD -Value $ExecutionContext.SessionState.Path.CurrentLocation -Force -ErrorAction Stop;",
    "if (-not (Test-RequestedLocation $PWD.Path)) { throw 'Location mismatch' }",
    "}",
    "} } catch { [System.Console]::Error.WriteLine('Shell working directory could not be established'); exit 1 };\n",
  ].join(" ");
  // Encode the entire script so its text cannot change how the command line splits.
  const encoded = Buffer.from(WIN32_POWERSHELL_UTF8_CONSOLE + establishDirectory + command, "utf16le").toString("base64");
  return `"${win32SystemBinary("WindowsPowerShell/v1.0/powershell", { SystemRoot: systemRoot })}" ${WIN32_POWERSHELL_STARTUP_ARGS.join(" ")} -EncodedCommand ${encoded}`;
}

// Why the Bash tool does not run under MXC, for the tool result.
export const MXC_BASH_UNAVAILABLE_MESSAGE =
  "Bash cannot run in the Windows sandbox on this host: Ave confines shell commands with " +
  "Microsoft Execution Containers here, and Git Bash (MSYS2) cannot start inside a container " +
  "(it is denied the named-object directory it creates at startup). Use the PowerShell tool for isolated execution.";

async function sha256OfFile(path: string): Promise<string> {
  const [{ createHash }, { readFile }] = await Promise.all([import("node:crypto"), import("node:fs/promises")]);
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

const verifiedLaunchers = new Map<string, { identity: string; verified: Promise<void> }>();

export class MxcLauncherIntegrityError extends Error {}

function getHostWxcExecFile(): { path: string; identity: string } {
  const path = wxcExecPathFor(getHostResources().resourcePath, process.arch);
  if (path === undefined) throw new MxcLauncherIntegrityError("Contained shell launcher is missing from this installation");
  const stats = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (stats?.isFile() !== true) throw new MxcLauncherIntegrityError("Contained shell launcher is missing from this installation");
  return { path, identity: `${path}:${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}` };
}

export function getHostWxcExecIdentity(): string {
  return getHostWxcExecFile().identity;
}

/** The launch commit reads the installed bytes even when the async verifier already cached this identity. */
export function assertHostWxcExecPin(expectedIdentity: string): void {
  const { path, identity } = getHostWxcExecFile();
  if (identity !== expectedIdentity) throw new MxcLauncherIntegrityError("Contained launcher identity changed");
  const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
  if (digest !== pinnedWxcExecSha256(process.arch) || getHostWxcExecIdentity() !== identity) {
    throw new MxcLauncherIntegrityError("Contained launcher no longer matches the pinned build");
  }
}

// The protected installation permits reusing the digest for the same file identity.
export async function resolveHostWxcExecPath(expectedIdentity?: string): Promise<string> {
  const { path, identity } = getHostWxcExecFile();
  if (expectedIdentity !== undefined && expectedIdentity !== identity) throw new MxcLauncherIntegrityError("Contained shell launcher changed before verification");
  let entry = verifiedLaunchers.get(path);
  if (entry?.identity !== identity) {
    const pinned = pinnedWxcExecSha256(process.arch);
    const verified = sha256OfFile(path).then((digest) => {
      if (digest !== pinned) throw new MxcLauncherIntegrityError(`Contained shell launcher ${path} is not the pinned build`);
    }, (error: unknown) => {
      if (verifiedLaunchers.get(path)?.verified === verified) verifiedLaunchers.delete(path);
      throw error;
    });
    entry = { identity, verified };
    verifiedLaunchers.set(path, entry);
  }
  await entry.verified;
  if (getHostWxcExecIdentity() !== identity) throw new MxcLauncherIntegrityError("Contained shell launcher changed during verification");
  return path;
}

// Run one detection step against this host's shipped binary, in a fresh probe directory.
async function withHostMxcDeps<T extends MxcSupport>(
  step: (deps: DetectMxcSupportDeps, assertLaunch: () => void, release: () => Promise<void>) => Promise<T>,
  expectedLauncherIdentity: string | undefined,
  assertRoot?: () => void,
  probeHelper?: MxcStartProbeHelper,
  quit?: AbortSignal,
): Promise<T> {
  const [{ execFile }, { existsSync }, { rm }, { createMxcProbeDirectory }, os, path] = await Promise.all([
    import("node:child_process"),
    import("node:fs"),
    import("node:fs/promises"),
    import("./mxc-probe-directory.js"),
    import("node:os"),
    import("node:path"),
  ]);
  // The probe containers write only into a fresh directory of their own.
  const probeDirectory = process.platform === "win32" ? await createMxcProbeDirectory() : os.tmpdir();
  // At container exit the directory is no longer in use. The packet listener
  // has its own lifetime and can finish while the directory is being removed.
  let removal: Promise<void> | undefined;
  const release = () => removal ??= probeDirectory === os.tmpdir()
    ? Promise.resolve() : rm(probeDirectory, { recursive: true, force: true });
  const assertLaunch = () => {
    assertRoot?.();
    if (expectedLauncherIdentity === undefined || getHostWxcExecIdentity() !== expectedLauncherIdentity) {
      throw new MxcLauncherIntegrityError("Contained shell launcher changed before spawn");
    }
  };
  let result: T;
  try {
    result = await step({
      platform: process.platform,
      arch: process.arch,
      resourcePath: getHostResources().resourcePath,
      windowsBuild: process.platform === "win32" ? os.release() : null,
      exists: existsSync,
      sha256: sha256OfFile,
      probeDirectory,
      systemRoot: process.platform === "win32" ? windowsSystemRoot() : "",
      ...(probeHelper === undefined ? {} : { probeHelper }),
      networkSnapshot: async (signal, timeoutMs) => {
        const { withWindowsPathKindHelperAsync } = await import("../main/windows-paths/path-kind-launcher.js");
        return withWindowsPathKindHelperAsync(async helper => {
          signal.throwIfAborted();
          assertLaunch();
          return new Promise<MxcRunResult>((resolve, reject) => {
            execFile(helper, ["--mxc-host-network"], {
              cwd: path.dirname(helper), signal, timeout: timeoutMs, windowsHide: true, maxBuffer: MXC_MAX_LAUNCHER_OUTPUT_BYTES,
            }, (error, stdout, stderr) => {
              if (error) reject(error);
              else resolve({ code: 0, stdout, stderr });
            });
          });
        }, signal);
      },
      run: async (file, args, timeoutMs) => {
        // Only the two read-only queries. A container launch has no such prefix and must never be repeated.
        const query = process.platform === "win32" && args.length === 3 && args[1] === "--config-base64"
          && (args[0] === "--probe" || args[0] === "--dry-run") && file === wxcExecPathFor(getHostResources().resourcePath, process.arch);
        const deadline = performance.now() + timeoutMs;
        const directory = query ? lstatSync(probeDirectory, { bigint: true }) : undefined;
        const launch = (watch: boolean) => new Promise<MxcRunResult | undefined>((resolve, reject) => {
          assertLaunch();
          quit?.throwIfAborted();
          const timeout = query ? Math.floor(deadline - performance.now()) : timeoutMs;
          if (timeout < 1) throw new Error("MXC probe deadline reached");
          let timer: ReturnType<typeof setTimeout> | undefined;
          let stopped = false;
          const disarm = () => clearTimeout(timer);
          const child = execFile(file, [...args], {
            cwd: path.dirname(file), timeout, windowsHide: true, maxBuffer: MXC_MAX_LAUNCHER_OUTPUT_BYTES, ...(quit === undefined ? {} : { signal: quit }),
          }, (error, stdout, stderr) => {
            disarm();
            // execFile finishes on close. Require the observed exit signal as well as our own successful stop.
            if (stopped && error?.killed && error.code === null && error.signal === "SIGTERM" && child.signalCode === "SIGTERM"
              && child.exitCode === null && stdout === "" && stderr === "") {
              resolve(undefined);
              return;
            }
            const code = error === null ? 0 : typeof error.code === "number" ? error.code : null;
            if (error !== null && code === null) reject(error);
            else resolve({ code, stdout, stderr });
          });
          if (!watch) return;
          timer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) stopped = killChild(child, "SIGTERM");
          }, TOOL_TIMEOUT_POLICY.mxcStaticProbeStallMs);
          child.stdout?.once("data", disarm);
          child.stderr?.once("data", disarm);
          child.once("exit", disarm);
        });
        const first = await launch(query);
        if (first !== undefined) return first;
        const verifyRetry = () => {
          const current = lstatSync(probeDirectory, { bigint: true, throwIfNoEntry: false });
          if (!directory?.isDirectory() || !current?.isDirectory() || current.dev !== directory.dev || current.ino !== directory.ino
            || current.ctimeNs !== directory.ctimeNs || expectedLauncherIdentity === undefined) {
            throw new MxcLauncherIntegrityError("MXC probe directory or launcher changed");
          }
          assertHostWxcExecPin(expectedLauncherIdentity);
        };
        verifyRetry();
        const second = await launch(false);
        verifyRetry();
        if (!second || performance.now() >= deadline) throw new Error("MXC probe deadline reached");
        return second;
      },
    }, assertLaunch, release);
  } finally {
    await release();
  }
  if (expectedLauncherIdentity !== undefined) assertLaunch();
  return result;
}

// detectMxcPrerequisites against this host's shipped binary (boot path).
export async function detectHostMxcPrerequisites(expectedLauncherIdentity?: string): Promise<MxcSupport> {
  let identity = expectedLauncherIdentity;
  if (identity === undefined && process.platform === "win32") {
    try { identity = getHostWxcExecIdentity(); } catch { /* Without a pin the launcher cannot run. */ }
  }
  return await withHostMxcDeps(detectMxcPrerequisites, identity);
}

// The start probe's only extra read: the pinned ave-job.exe, unless the protected read floor covers it (D-L5).
export async function resolveHostMxcStartProbeHelper(): Promise<MxcStartProbeHelper | undefined> {
  // Named bindings only: os-sandbox imports this module statically, and its namespace holds raw teardown primitives.
  const { getProtectedReadDenyFloor, protectedReadDenyMatcher } = await import("./os-sandbox.js");
  const bootstrap = resolveOptionalMxcProbeBootstrap();
  if (bootstrap.kind === "unverified") log.warn(mxcProbeHelperWarning(bootstrap.path, bootstrap.reason, "resolve"));
  if (bootstrap.kind !== "verified") return undefined;
  // Both spellings belong to one admission. Never carry the compiled floor into another launch.
  return withSharedLookups(() => {
    let covering: ReturnType<typeof protectedReadDenyMatcher> | undefined;
    return mxcStartProbeHelper(bootstrap, path => {
      covering ??= protectedReadDenyMatcher(getProtectedReadDenyFloor());
      return covering(path);
    });
  });
}

/** probeMxcStartWithoutProxy against this host's shipped binary. Throws when the start could not be judged. */
export async function probeHostMxcStartWithoutProxy(launcherIdentity: string, quit?: AbortSignal): Promise<MxcStartSupport> {
  const { requireMxcContainerStartRoot } = await import("./mxc-runtime-root.js");
  const root = requireMxcContainerStartRoot();
  await resolveHostWxcExecPath(launcherIdentity);
  return await withHostMxcDeps(probeMxcStartWithoutProxy, launcherIdentity, () => {
    if (requireMxcContainerStartRoot() !== root) throw new Error("Container runtime root changed before the start probe");
  }, undefined, quit);
}

// probeMxcPowerShellStart against this host's shipped binary (after boot).
export async function probeHostMxcPowerShellStart(expectedLauncherIdentity?: string, check?: MxcEarlyStartAnswer | "availability", quit?: AbortSignal): Promise<MxcStartSupport> {
  // The probe starts a container too: a runtime root that was not proved private refuses it, under its own reason.
  const { MxcRuntimeRootError, requireMxcContainerStartRoot } = await import("./mxc-runtime-root.js");
  try {
    const root = requireMxcContainerStartRoot();
    const launcherIdentity = expectedLauncherIdentity ?? getHostWxcExecIdentity();
    await resolveHostWxcExecPath(launcherIdentity);
    // Index admission needs a fresh contained exit, but cannot publish a network verdict.
    // Boot and loss confirmation still own the complete egress measurement.
    const early = check === "availability" ? undefined : check;
    const openListener = process.platform === "win32" && check !== "availability"
      ? (await import("./egress-invocation-listener.js")).openInvocationProxyListener : undefined;
    const probeHelper = openListener && await resolveHostMxcStartProbeHelper();
    return await withHostMxcDeps((deps, assertLaunch, release) => probeMxcPowerShellStart(deps, openListener, early && {
      signal: early.signal,
      onAnswer: (support) => {
        // An early success must pass the same cleanup and launch checks as
        // the full result. Any failure is reported by the full path.
        void release().then(() => {
          assertLaunch();
          early.onAnswer(support);
        }).catch(() => {});
      },
    }), launcherIdentity, () => {
      if (requireMxcContainerStartRoot() !== root) throw new MxcRuntimeRootError("Container runtime root changed before the start probe");
    }, probeHelper, quit);
  } catch (error) {
    if (!(error instanceof MxcRuntimeRootError)) throw error;
    const detail = process.platform === "win32" ? "runtime-root-unproved" : `runtime root proof failed: ${error.message}`;
    return { state: "unavailable", reason: "runtime-root-unproved", windowsBuild: null, detail };
  }
}
