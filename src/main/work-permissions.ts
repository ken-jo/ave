/** Which computers may hand work to this one, in which folders, and over which way. Being connected is not enough: the person permits
 * it here, and it ends with the connection it travels over. */
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { isMissingPathError } from "../lib/atomic-file.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { createLogger } from "../lib/logger.js";
import { hasExactKeys, isRecord, isStringArray } from "../shared/is-record.js";
import { isNonNegativeSafeInteger } from "../shared/safe-integer.js";
import type { PairedPeer, WorkSource } from "./own-computer-way.js";
import { openFeatureNamespace, type FeatureNamespaceHandle } from "./storage/feature-namespace.js";
import { isUuid } from "./tailnet-pairing-binding.js";

const log = createLogger("own-computers");
const FILE_NAME = "work-permissions.json";

export interface WorkPermission {
  /** The pairing id. */
  readonly computerId: string;
  readonly way: "tailscale";
  /** Paths of projects here. */
  readonly folders: readonly string[];
  readonly allowedAt: number;
}

function isWorkPermission(value: unknown): value is WorkPermission {
  return isRecord(value) && hasExactKeys(value, ["computerId", "way", "folders", "allowedAt"])
    && isUuid(value.computerId) && value.way === "tailscale" && isStringArray(value.folders) && isNonNegativeSafeInteger(value.allowedAt);
}

export interface WorkPermissions extends WorkSource {
  current(): readonly WorkPermission[];
  /** The projects of this computer the person can choose from. */
  projects(): PairedPeer["folders"];
  /** Replaces what the computer was permitted before. */
  allow(computerId: string, folderIds: readonly string[]): Promise<boolean>;
  end(computerId: string): Promise<boolean>;
  /** Ends what lost its connection. */
  refresh(): void;
}

/** An unreadable file is an error, never an empty list. */
export async function openWorkPermissions({ connectedName, folderPaths, namespace = openFeatureNamespace("tailnet-sharing", undefined, { role: "authority" }), now = Date.now }: {
  /** The computer's name while the connection the permission travels over stands. */
  readonly connectedName: (permission: Pick<WorkPermission, "computerId" | "way">) => string | null;
  readonly folderPaths: () => readonly string[];
  readonly namespace?: FeatureNamespaceHandle;
  readonly now?: () => number;
}): Promise<WorkPermissions> {
  let permissions: readonly WorkPermission[] = [];
  try {
    const saved: unknown = JSON.parse(await readFile(join(namespace.dir, FILE_NAME), "utf8"));
    if (!isRecord(saved) || saved.version !== 1 || !Array.isArray(saved.permissions) || !saved.permissions.every(isWorkPermission)) throw new Error("work-permissions-invalid");
    permissions = saved.permissions;
  } catch (error) {
    if (!isMissingPathError(error)) throw new Error("work-permissions-unreadable", { cause: error });
  }
  const listeners: (() => void)[] = [];
  let written: Promise<void> = Promise.resolve();
  /** In force at once; resolves when it is on disk. */
  const change = (next: readonly WorkPermission[]) => {
    permissions = next;
    for (const listener of listeners) listener();
    written = written.catch(() => undefined).then(() => namespace.writeJson(FILE_NAME, { version: 1, permissions }));
    return written;
  };
  const projects = () => folderPaths().map((path) => ({ id: sha256Hex(path).slice(0, 24), name: basename(path) || path, path }));
  const without = (computerId: string) => permissions.filter((entry) => entry.computerId !== computerId);

  /** How often each permission ended, so that a new one does not revive what came in under an earlier one. */
  const ends = new Map<string, number>();
  const peer: WorkPermissions["peer"] = (computerId) => {
    const permission = permissions.find((entry) => entry.computerId === computerId);
    const name = permission && connectedName(permission);
    if (!permission || !name) return null;
    const ended = ends.get(computerId);
    return { id: computerId, name, isCurrent: () => ends.get(computerId) === ended && peer(computerId) !== null, folders: projects().filter(({ path }) => permission.folders.includes(path)) };
  };
  const end: WorkPermissions["end"] = async (computerId) => {
    if (!permissions.some((entry) => entry.computerId === computerId)) return false;
    log.info({ computerId }, "work permission ended");
    ends.set(computerId, (ends.get(computerId) ?? 0) + 1);
    await change(without(computerId));
    return true;
  };

  return {
    current: () => permissions,
    peer,
    subscribe(listener) { listeners.push(listener); },
    projects,
    async allow(computerId, folderIds) {
      const way = "tailscale";
      const folders = projects().filter(({ id }) => folderIds.includes(id));
      const name = connectedName({ computerId, way });
      if (!name || folders.length === 0 || folders.length !== new Set(folderIds).size) return false;
      try {
        await change([...without(computerId), { computerId, way, folders: folders.map(({ path }) => path), allowedAt: now() }]);
      } catch (error) {
        await end(computerId).catch(() => undefined);
        throw error;
      }
      log.info({ computer: name, folders: folders.map((folder) => folder.name) }, "work permitted");
      return true;
    },
    end,
    refresh() {
      for (const permission of permissions) {
        if (connectedName(permission) === null) void end(permission.computerId).catch((err: unknown) => log.error({ err }, "the end of a work permission was not saved"));
      }
    },
  };
}
