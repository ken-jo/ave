export const PLUGIN_DATA_DIR_NAME = "data";

/** Host-only storage stays outside child write envelopes, preserving HostApi effect and DLP checks. */
export const PLUGIN_HOST_STORAGE_DIR_NAME = "storage";

/** Build storage in host-only staging, then rename it atomically; interrupted copies restart on boot. */
export const PLUGIN_HOST_STORAGE_MIGRATION_DIR_NAME = ".storage-migrating";

/** Host-allocated worker state lives under workers/<workerId>/: written by that worker only, never inside the child-writable data dir. */
export const PLUGIN_WORKER_STATE_DIR_NAME = "workers";

/** Workers no longer get sockets; run/ stays a reserved runtime name so directories that older hosts created are carried, never packaged. */
export const PLUGIN_WORKER_RUN_DIR_NAME = "run";

/** Plugin-bound sockets and host-allocated worker sockets use separate roots with different ownership. */
export const PLUGIN_OWN_SOCKET_DIR_NAME = "sockets";

/** Rename socket entries into host-only staging before inspection so the child cannot swap them. */
export const PLUGIN_SOCKET_CARRY_DIR_NAME = ".sockets-carry";

/** Rename entries into host-only discard before recursive deletion; child-writable trees can race with links. */
export const PLUGIN_SOCKET_DISCARD_DIR_NAME = ".sockets-discard";

/** Runtime directories must be excluded from receipts and payloads, and carried across root swaps. */
export const PLUGIN_RUNTIME_DIR_NAMES: ReadonlySet<string> = new Set([
  PLUGIN_DATA_DIR_NAME,
  PLUGIN_HOST_STORAGE_DIR_NAME,
  PLUGIN_HOST_STORAGE_MIGRATION_DIR_NAME,
  PLUGIN_WORKER_STATE_DIR_NAME,
  PLUGIN_WORKER_RUN_DIR_NAME,
  PLUGIN_OWN_SOCKET_DIR_NAME,
  PLUGIN_SOCKET_CARRY_DIR_NAME,
  PLUGIN_SOCKET_DISCARD_DIR_NAME,
]);

/** Reject runtime-directory names case-insensitively on every platform so payloads remain safe to install elsewhere. */
export function isPluginRuntimeDirName(name: string): boolean {
  const canonical = name.normalize("NFC").toLocaleUpperCase("en-US");
  for (const runtimeDir of PLUGIN_RUNTIME_DIR_NAMES) {
    if (runtimeDir.toLocaleUpperCase("en-US") === canonical) return true;
  }
  return false;
}

/** Default desktop filesystems fold case; Linux paths remain case-sensitive. */
