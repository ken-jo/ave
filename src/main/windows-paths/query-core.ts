import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { withVerifiedWindowsExecutable } from "../../../scripts/lib/windows-locked-executable.mjs";
import type { CoreWindowsQueryParams } from "../../core-protocol/messages.js";
import { readDevelopmentOnlyEnvVar } from "../../shared/development-env-policy.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import type { CoreProcess } from "../core-process.js";
import { getHostResources } from "../host-resources.js";

declare const __AVE_WINDOWS_QUERY_CORE__: { relativePath: string; sha256: string } | null;

type Query = CoreWindowsQueryParams["operation"];

/** Selected by the composition root, never by a worker or an IPC caller. A failed
 * owner remains selected so no query is replayed through a different process. */
export class WindowsQueryCore {
  #core?: CoreProcess;
  #ready?: Promise<CoreProcess>;
  #closed = false;

  constructor(private readonly binary: string, private readonly digest: string) {}

  async #start(): Promise<CoreProcess> {
    const { CoreProcess } = await import("../core-process.js");
    if (this.#closed) throw new Error("Windows query service stopped");
    const core = new CoreProcess(this.binary, TOOL_TIMEOUT_POLICY.windowsPathKindQueryMs,
      (file, args, options) => withVerifiedWindowsExecutable(file, this.digest, path =>
        spawn(path, args, { ...options, cwd: dirname(path), shell: false })));
    this.#core = core;
    await core.start();
    return core;
  }

  async query(operation: Query, drive: string | undefined, timeout: number, expired: () => Error): Promise<string | null> {
    if (this.#closed) throw new Error("Windows query service stopped");
    const end = performance.now() + timeout;
    // The caller may have only a few milliseconds left. Its timer must not
    // retire the shared session. Drain a late read under the OS watchdog.
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      this.#ready ??= this.#start();
      const observation = this.#ready.then(core => {
        if (done || performance.now() >= end) throw expired();
        return core.windowsQuery(operation, drive, TOOL_TIMEOUT_POLICY.windowsPathKindQueryMs);
      });
      const value = await Promise.race([observation, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(expired()), timeout);
      })]);
      if (performance.now() >= end) throw expired();
      return value;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "timeout") throw expired();
      throw error;
    } finally {
      done = true;
      clearTimeout(timer);
    }
  }

  shutdown(): Promise<void> | undefined {
    this.#closed = true;
    return this.#core?.shutdown();
  }
}

let owner: WindowsQueryCore | undefined;

export function configureWindowsQueryCore(): void {
  if (process.platform !== "win32" || typeof __AVE_WINDOWS_QUERY_CORE__ === "undefined" || !__AVE_WINDOWS_QUERY_CORE__) return;
  const { resourcePath, isPackaged } = getHostResources();
  if (readDevelopmentOnlyEnvVar("AVE_NATIVE_WINDOWS_QUERIES", process.env, isPackaged) !== "1") return;
  const { relativePath, sha256 } = __AVE_WINDOWS_QUERY_CORE__;
  owner ??= new WindowsQueryCore(resolve(resourcePath, "..", relativePath), sha256);
}

export function windowsQueryCore(): WindowsQueryCore | undefined {
  return owner;
}
