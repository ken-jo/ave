/**
 * The one ngrok tunnel this app may hold. A free account has a single public address, so a second start is refused instead of
 * competing for it. ngrok is the user's own install with the user's own sign-in: this module never fetches it, never reads or
 * changes its configuration and handles no token.
 *
 * ngrok must not outlive this app: its address would lead to a local port that any other program can take next. It ends with the
 * app also after a crash, through the job object on Windows and the launch group's watcher elsewhere. Only the process started
 * here is ever ended or asked for its address; another ngrok on this computer is not looked for.
 */
import type { ChildProcess } from "node:child_process";
import { get } from "node:http";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { createLogger } from "../lib/logger.js";
import type { TunnelFeature } from "../shared/artifact-share.js";
import { findHostProgram } from "../shared/host-program-path.js";
import {
  assertManagedChildProcessAdmissionOpen,
  forceKillManagedChildProcess,
  spawnGatedManagedProcess,
  trackManagedChildProcess,
} from "./managed-child-processes.js";
import { spawnWindowsJobProcess } from "./windows-job-launcher.js";

const log = createLogger("ngrok-tunnel");
const LABEL = "ngrok-tunnel";
/** The first start of a program from the Windows store can take 15 seconds before it writes its first line. */
const START_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 5_000;
const ADDRESS_POLL_MS = 250;
const LOCAL_API_TIMEOUT_MS = 1_000;
const LOCAL_API_MAX_CHARS = 256 * 1024;
const LOOPBACK = "127.0.0.1";

type NgrokTunnelErrorCode = "not-installed" | "not-signed-in" | "limit-reached" | "start-failed" | "in-use";

export class NgrokTunnelError extends Error {
  constructor(readonly code: NgrokTunnelErrorCode, readonly usedBy?: TunnelFeature) {
    super(`ngrok tunnel: ${code}`);
    this.name = "NgrokTunnelError";
  }
}

export interface NgrokTunnel {
  /** `https://host`, without a trailing slash. */
  readonly publicBaseUrl: string;
  /** Resolves once, when the tunnel is gone for either reason. */
  readonly stopped: Promise<{ reason: "stopped" | "died" }>;
  /** Resolves when ngrok is gone. Rejects while it still runs; the tunnel then stays held and this can be called again. */
  stop(): Promise<void>;
}

interface NgrokProgram {
  readonly executable: string;
  readonly leadingArgs?: readonly string[];
  readonly startTimeoutMs: number;
}

interface TunnelRequest {
  readonly port: number;
  readonly feature: TunnelFeature;
}

const SIGN_IN_ERRORS = new Set(["105", "106", "107", "4018"]);
const LIMIT_ERRORS = new Set(["108", "324", "334", "348", "349", "350", "351", "725", "727"]);

function failureOf(ngrokError: string): NgrokTunnelErrorCode {
  if (SIGN_IN_ERRORS.has(ngrokError)) return "not-signed-in";
  return LIMIT_ERRORS.has(ngrokError) ? "limit-reached" : "start-failed";
}

/** The child gets what it needs to run, find its own config and reach the network; none of this app's own keys. */
const CHILD_ENV_NAMES = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC", "TEMP", "TMP", "TMPDIR",
  "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "XDG_CONFIG_HOME", "USER", "USERNAME", "LANG",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY",
]);

function childEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => CHILD_ENV_NAMES.has(name.toUpperCase())));
}

function publicOrigin(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

function forwardsTo(target: unknown, port: number): boolean {
  return typeof target === "string" && target.replace(/\/$/u, "").endsWith(`:${port}`);
}

/**
 * Everything this app assumes about ngrok's log output. The error codes are documented; the shape of the address record is not
 * and has not been confirmed against the real program, so the local API is asked too, where this very ngrok says it listens.
 */
function readLogLine(line: string, port: number): { address?: string; ngrokError?: string; apiPort?: number } {
  const ngrokError = /\bERR_NGROK_(\d+)\b/u.exec(line)?.[1];
  if (ngrokError !== undefined) return { ngrokError };
  try {
    const record = JSON.parse(line) as { obj?: unknown; url?: unknown; addr?: unknown } | null;
    const apiPort = record?.obj === "web" && typeof record.addr === "string" ? /^127\.0\.0\.1:(\d+)$/u.exec(record.addr)?.[1] : undefined;
    if (apiPort !== undefined) return { apiPort: Number(apiPort) };
    const address = record !== null && forwardsTo(record.addr, port) ? publicOrigin(record.url) : null;
    return address === null ? {} : { address };
  } catch {
    return {};
  }
}

function readLocalApi(apiPort: number): Promise<unknown> {
  return new Promise((resolve) => {
    const request = get({ host: LOOPBACK, port: apiPort, path: "/api/endpoints", timeout: LOCAL_API_TIMEOUT_MS }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        body += chunk;
        if (body.length > LOCAL_API_MAX_CHARS) request.destroy();
      });
      response.on("end", () => {
        try {
          resolve(JSON.parse(body));
        } catch {
          resolve(null);
        }
      });
      response.on("close", () => resolve(null));
    });
    request.on("timeout", () => request.destroy());
    request.on("error", () => resolve(null));
  });
}

async function askLocalApi(apiPort: number, port: number): Promise<string | null> {
  const endpoints = (await readLocalApi(apiPort) as { endpoints?: unknown } | null)?.endpoints;
  if (!Array.isArray(endpoints)) return null;
  for (const endpoint of endpoints as ({ url?: unknown; upstream?: { url?: unknown } } | null)[]) {
    const address = forwardsTo(endpoint?.upstream?.url, port) ? publicOrigin(endpoint?.url) : null;
    if (address !== null) return address;
  }
  return null;
}

function launch(program: NgrokProgram, port: number): ChildProcess {
  // Inspection off: ngrok's local web page would otherwise keep a copy of every request.
  const args = [...program.leadingArgs ?? [], "http", `${LOOPBACK}:${port}`,
    "--inspect=false", "--log=stdout", "--log-format=json", "--log-level=info"];
  const options = { cwd: homedir(), env: childEnv() };
  if (process.platform !== "win32") {
    let launched: ChildProcess | undefined;
    // The gate reports the process before it lets ngrok run, so a stop finds it from the start; a gate that fails ends it.
    const gate = spawnGatedManagedProcess(program.executable, args, { ...options, stdio: ["ignore", "pipe", "pipe"] },
      { label: LABEL, onSpawn: (child) => { launched = child; }, assertStillValid: () => undefined });
    gate.catch(() => log.warn("ngrok was not launched"));
    if (!launched) throw new NgrokTunnelError("start-failed");
    return launched;
  }
  assertManagedChildProcessAdmissionOpen(LABEL);
  const child = spawnWindowsJobProcess(program.executable, args, options);
  // Ending the launcher ends its job, and with it ngrok.
  trackManagedChildProcess(child, { label: LABEL, cooperativeStop: () => { child.kill(); } });
  return child;
}

/** The address, or the reason there is none. */
function waitForAddress(child: ChildProcess, program: NgrokProgram, port: number, gone: Promise<unknown>): Promise<{ address: string } | { ngrokError: string | null }> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (outcome: { address: string } | { ngrokError: string | null }) => {
      if (done) return;
      done = true;
      clearInterval(poll);
      clearTimeout(deadline);
      resolve(outcome);
    };
    let asking = false;
    let apiPort: number | undefined;
    const poll = setInterval(() => {
      if (asking || apiPort === undefined) return;
      asking = true;
      void askLocalApi(apiPort, port).then((address) => {
        asking = false;
        if (address !== null) finish({ address });
      });
    }, ADDRESS_POLL_MS);
    const deadline = setTimeout(() => finish({ ngrokError: null }), program.startTimeoutMs);
    // Both streams are read to the end so ngrok never blocks on a full pipe; nothing of them is logged.
    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue;
      createInterface({ input: stream, crlfDelay: Infinity }).on("line", (line) => {
        if (done) return;
        const { address, ngrokError, apiPort: listening } = readLogLine(line, port);
        apiPort ??= listening;
        if (ngrokError !== undefined) finish({ ngrokError });
        else if (address !== undefined) finish({ address });
      });
    }
    void gone.then(() => finish({ ngrokError: null }));
  });
}

function open(program: NgrokProgram, port: number): Pick<NgrokTunnel, "stopped" | "stop"> & { tunnel: Promise<NgrokTunnel> } {
  let child: ChildProcess;
  try {
    child = launch(program, port);
  } catch {
    throw new NgrokTunnelError("start-failed");
  }
  let stopping = false;
  const stopped = new Promise<{ reason: "stopped" | "died" }>((resolve) => {
    const settle = () => resolve({ reason: stopping ? "stopped" : "died" });
    child.once("close", settle);
    child.once("error", () => { if (child.pid === undefined) settle(); });
  });
  const stop = async (): Promise<void> => {
    stopping = true;
    await forceKillManagedChildProcess(child, "ngrok tunnel stopped");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("ngrok still runs after it was stopped")), STOP_TIMEOUT_MS);
    });
    await Promise.race([stopped, late]).finally(() => clearTimeout(timer));
  };
  const tunnel = waitForAddress(child, program, port, stopped).then(async (outcome) => {
    if ("address" in outcome) return { publicBaseUrl: outcome.address, stopped, stop };
    await stop().catch(() => log.warn("ngrok still runs after a failed start"));
    const code = outcome.ngrokError === null ? "start-failed" : failureOf(outcome.ngrokError);
    log.warn({ code, ngrokError: outcome.ngrokError }, "ngrok did not open a tunnel");
    throw new NgrokTunnelError(code);
  });
  return { tunnel, stopped, stop };
}

let holder: { readonly feature: TunnelFeature; stop(): Promise<void> } | null = null;

async function startWith(findProgram: () => NgrokProgram | null, { port, feature }: TunnelRequest): Promise<NgrokTunnel> {
  if (holder) throw new NgrokTunnelError("in-use", holder.feature);
  const program = findProgram();
  if (!program) throw new NgrokTunnelError("not-installed");
  const opening = open(program, port);
  const mine = { feature, stop: opening.stop };
  holder = mine;
  // Held until the program is gone, not until somebody asked it to go.
  void opening.stopped.then(() => { if (holder === mine) holder = null; });
  return opening.tunnel;
}

function installedNgrok(): NgrokProgram | null {
  const executable = findHostProgram("ngrok");
  return executable === null ? null : { executable, startTimeoutMs: START_TIMEOUT_MS };
}

export function startNgrokTunnel(request: TunnelRequest): Promise<NgrokTunnel> {
  return startWith(installedNgrok, request);
}

export function isNgrokInstalled(): boolean {
  return installedNgrok() !== null;
}

/** Ends the tunnel `feature` holds or is starting. Its owner learns of it through `stopped`, or through the failed start. Rejects while ngrok still runs. */
export async function stopNgrokTunnel(feature: TunnelFeature): Promise<void> {
  if (holder?.feature === feature) await holder.stop();
}

export function _startNgrokTunnelForTest(program: NgrokProgram | null, request: TunnelRequest): Promise<NgrokTunnel> {
  return startWith(() => program, request);
}
