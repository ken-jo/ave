/**
 * cli/http-client.ts — HTTP transport for the Ave CLI and `ave mcp`.
 *
 *   1. {@link readLocalApiConnection} discovers the running server from the main process's discovery file
 *      (`~/.ave/local-api/server.json`) through the same feature-namespace helper the main module writes it with.
 *   2. {@link createHttpAppCommandApi} POSTs `{ command, args, caller }` to `/v1/dispatch` with the bearer secret.
 *
 * The server stamps the origin itself; nothing the client sends selects authority. `caller` is a display/audit claim.
 *
 * No-throw: every transport failure resolves to `{ ok: false, error: "<code>" }`. Refusals from the host (403 bodies)
 * pass through verbatim. The request uses `node:http` without a response deadline of its own, because an approval card
 * may legitimately wait minutes; the caller bounds the wait with `timeoutMs`, and giving up closes the socket, which makes
 * the host retract the card.
 */
import { request as httpRequest } from "node:http";
import type { AppCommandApi, AppCommandResult } from "../api/app-command-runner.js";
import {
  LOCAL_API_INFO_FILE,
  type LocalApiServerInfoFile,
  LOCAL_API_FEATURE,
} from "../shared/local-api-discovery.js";
import { openFeatureNamespace } from "../main/storage/feature-namespace.js";

/** Transport failure: the loopback server could not be reached, or went away mid-flight. */
export const CLI_SERVER_UNAVAILABLE = "server-unavailable";
/** Transport failure: the bearer secret was rejected (HTTP 401). */
const CLI_UNAUTHORIZED = "unauthorized";
/** Transport failure: an unexpected HTTP status or body. */
const CLI_UNEXPECTED_RESPONSE = "unexpected-response";
/** Transport failure: the caller's own wait ran out; the host retracts any pending card. */
export const CLI_TIMEOUT = "client-timeout";

/** The discovery info the CLI needs to reach a running server. */
export interface CliConnection {
  /** The actual bound loopback port. */
  port: number;
  /** The per-boot bearer secret. */
  secret: string;
}

/**
 * Read the local API discovery file and return a {@link CliConnection}, or null
 * when the server is not running. The path + file shape come from the main
 * module ({@link LOCAL_API_INFO_FILE} + {@link LocalApiServerInfoFile}) and the
 * `openFeatureNamespace` helper — the SAME single source of truth the server
 * writes with — so a path/shape change can never drift between writer + reader.
 *
 * Null cases (server not running): missing/corrupt file (namespace read falls
 * back), or a tombstone (`port <= 0` or empty `secret`) written on shutdown.
 */
export async function readLocalApiConnection(): Promise<CliConnection | null> {
  const ns = openFeatureNamespace(LOCAL_API_FEATURE, undefined, { role: "ordinary" });
  // Fallback sentinel doubles as a tombstone: a missing/corrupt file reads back
  // as port 0 / empty secret and is treated exactly like an explicit tombstone.
  const info = await ns.readJson<LocalApiServerInfoFile>(LOCAL_API_INFO_FILE, {
    port: 0,
    secret: "",
    pid: 0,
  }, { policy: "cache" });
  // Bound the file-sourced port strictly (integer, valid TCP range) — the
  // request host is pinned to 127.0.0.1, so the port is the ONLY value the
  // discovery file contributes to the connection target.
  if (!Number.isInteger(info.port) || info.port <= 0 || info.port > 65535 || info.secret.length === 0) {
    return null;
  }
  // Stale-after-crash detection: a crashed host never tombstones the file, so a
  // live-looking entry may point at a dead process. `kill(pid, 0)` probes
  // liveness without signalling (ESRCH → gone; EPERM → exists but foreign —
  // treat as alive, the connect attempt will fail closed anyway). Best-effort:
  // a recycled pid slips through and simply yields `server-unavailable`.
  if (info.pid > 0 && !isProcessAlive(info.pid)) {
    return null;
  }
  return { port: info.port, secret: info.secret };
}

/** Probe pid liveness via signal 0 (no signal is delivered). */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM = the process exists but belongs to another user — alive.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface HttpAppCommandApiOptions {
  /** Give up after this long; closing the request makes the host retract a pending approval card. */
  timeoutMs?: number;
}

/** Wrap a {@link CliConnection} as an {@link AppCommandApi} over the loopback `/v1/dispatch` endpoint. */
export function createHttpAppCommandApi(conn: CliConnection, options: HttpAppCommandApiOptions = {}): AppCommandApi<string> {
  return {
    run: ({ command, args, caller, signal }) => new Promise<AppCommandResult<string>>((resolve) => {
      const body = JSON.stringify({ command, ...(args === undefined ? {} : { args }), ...(caller ? { caller } : {}) });
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (result: AppCommandResult<string>): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const req = httpRequest({
        host: "127.0.0.1",
        port: conn.port,
        path: "/v1/dispatch",
        method: "POST",
        headers: {
          authorization: `Bearer ${conn.secret}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", () => finish({ ok: false, error: CLI_SERVER_UNAVAILABLE }));
        res.on("end", () => {
          if (res.statusCode === 401) return finish({ ok: false, error: CLI_UNAUTHORIZED });
          if (res.statusCode !== 200 && res.statusCode !== 403) return finish({ ok: false, error: CLI_UNEXPECTED_RESPONSE });
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
            if (typeof parsed !== "object" || parsed === null || typeof (parsed as { ok?: unknown }).ok !== "boolean") {
              return finish({ ok: false, error: CLI_UNEXPECTED_RESPONSE });
            }
            finish(parsed as AppCommandResult<string>);
          } catch {
            finish({ ok: false, error: CLI_UNEXPECTED_RESPONSE });
          }
        });
      });
      const giveUp = (error: string): void => {
        finish({ ok: false, error });
        req.destroy();
      };
      const onAbort = (): void => giveUp(CLI_TIMEOUT);
      // Listen for errors first: destroying a request that never connected emits one, and an unheard error crashes.
      req.on("error", () => finish({ ok: false, error: CLI_SERVER_UNAVAILABLE }));
      if (signal?.aborted) return giveUp(CLI_TIMEOUT);
      if (options.timeoutMs !== undefined) timer = setTimeout(onAbort, options.timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      req.end(body);
    }),
  };
}
