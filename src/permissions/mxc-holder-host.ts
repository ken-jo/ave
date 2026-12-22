import { hostExecutable } from "../main/host-resources.js";
import { win32 as winPath } from "node:path";

/** The Electron image and resources a Windows holder runs from. An installed build uses its own; a development build uses
 * the copy its development holder staged and holds (`mxc-dev-holder.ts`, the only caller of `setMxcDevHolderHost`). */
export interface MxcDevHolderHost {
  readonly executable: string;
  readonly resources: string;
  readonly supervisorEntry: string;
  /** The staged child entries (plugin child, memory map, code sandbox) by file name, run in place of the checkout's. */
  readonly entries: Readonly<Record<string, string>>;
  /** The Ave home the copy was staged under; the supervisor refuses an image anywhere else. */
  readonly home: string;
}

/** Names the development holder's Ave home to its supervisor. */
export const MXC_DEV_HOLDER_HOME_ENV = "AVE_MXC_DEV_HOLDER_HOME";

let devHost: MxcDevHolderHost | undefined;

export function setMxcDevHolderHost(host: MxcDevHolderHost): void {
  if (devHost !== undefined && devHost.executable !== host.executable) throw new Error("Development holder host is already set");
  devHost = Object.freeze({ ...host, entries: Object.freeze({ ...host.entries }) });
}

export function getMxcDevHolderHost(): MxcDevHolderHost | undefined {
  return devHost;
}

/** The Electron image a Windows holder starts in place of this process's own image. */
export function mxcHolderExecutable(): string {
  return devHost?.executable ?? hostExecutable();
}

/** A Windows container child of Ave's own code runs the staged entry when a development copy is staged: the checkout is not
 * granted to the container, and its package scope and packages are not reachable from there. */
export function mxcHolderAppEntry(entry: string): string {
  if (process.platform !== "win32" || devHost === undefined) return entry;
  const name = winPath.basename(entry);
  const staged = Object.hasOwn(devHost.entries, name) ? devHost.entries[name] : undefined;
  if (staged === undefined) throw new Error(`Development holder has no staged copy of ${name}`);
  return staged;
}

/** A Windows holder workload naming this process's own image runs the holder image instead. */
export function mxcHolderWorkloadCommand(command: string): string {
  return process.platform === "win32" && command === hostExecutable() ? mxcHolderExecutable() : command;
}

export function _resetMxcDevHolderHostForTest(): void {
  devHost = undefined;
}
