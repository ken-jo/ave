import { withLocalityDecision } from "../shared/local-path-io.js";
import type { PluginToolInvocationContext } from "../plugins/runtime/index.js";
import type { ToolPermissionContext } from "../tools/executor.js";
import { validateDirectoryAddition } from "../permissions/allowed-directories.js";
import { resolvePathForPolicy } from "../permissions/sensitive-paths.js";
import { createWorkspaceRootRevocationFilter } from "../permissions/workspace-root-lifecycle.js";

type PluginSurfacePermissionBase = Omit<
  ToolPermissionContext,
  "additionalDirectories" | "getAdditionalDirectories" | "onTurnDirectoryGrant" | "onSessionDirectoryGrant"
>;

export interface PluginSurfacePermissionScope {
  createPermissionContext(
    context: PluginToolInvocationContext,
    base: PluginSurfacePermissionBase,
  ): ToolPermissionContext;
  /** The person picked these folders in the dialog Ave opened for the plugin: until Ave quits, that plugin's own page may use them unasked. */
  addPickedFolders(pluginId: string, folders: readonly string[]): void;
  /** Removing a workspace root revokes covered session grants across all plugin subjects. */
  revokeWorkspaceRoot(
    removedRoot: string,
    options?: { readonly preserveRoots?: readonly string[] },
  ): { sessionDirectoriesRemoved: number; turnDirectoriesRemoved: number };
  /** The removal preview's question to every live-scope owner. Session grants run no turn, so removal aborts none here. */
  countTurnsAbortedByWorkspaceRootRemoval(removedRoot: string, options?: { readonly preserveRoots?: readonly string[] }): number;
}

export interface PluginSurfacePermissionScopeOptions {
  readPersistedDirectories: () => readonly string[];
  onSessionDirectoryAdded?: (subject: string, directory: string) => void;
  onSessionDirectoriesRevoked?: () => void;
}

export function pluginPermissionGrantSubject(context: PluginToolInvocationContext): string {
  return context.ownerPluginId ?? context.callerPluginId ?? "host";
}

export function createPluginSurfacePermissionScope(
  options: PluginSurfacePermissionScopeOptions,
): PluginSurfacePermissionScope {
  const sessionAdditionalDirectories = new Map<string, string[]>();

  const pickedFolders = new Map<string, string[]>();

  const addSessionDirectory = (subject: string, directory: string): void => {
    const current = sessionAdditionalDirectories.get(subject) ?? [];
    if (current.includes(directory)) return;
    sessionAdditionalDirectories.set(subject, [...current, directory]);
    options.onSessionDirectoryAdded?.(subject, directory);
  };

  return {
    addPickedFolders(pluginId, folders): void {
      // The same check as a folder approved on a card, and the folder itself rather than a link to it.
      const accepted = folders.filter((folder) => validateDirectoryAddition(folder).ok).map((folder) => resolvePathForPolicy(folder));
      pickedFolders.set(pluginId, [...new Set([...(pickedFolders.get(pluginId) ?? []), ...accepted])]);
    },
    countTurnsAbortedByWorkspaceRootRemoval(): number {
      return 0;
    },
    revokeWorkspaceRoot(
      removedRoot: string,
      revocation: { readonly preserveRoots?: readonly string[] } = {},
    ): { sessionDirectoriesRemoved: number; turnDirectoriesRemoved: number } {
      // Judge every owner's grants first; the live map changes only once the whole judgment has succeeded.
      const plan = withLocalityDecision(() => {
        const isRevoked = createWorkspaceRootRevocationFilter(
          removedRoot,
          revocation.preserveRoots ?? [],
        );
        return [sessionAdditionalDirectories, pickedFolders].flatMap((grants) => [...grants].map(([subject, directories]) => ({
          grants, subject, directories, retained: directories.filter((directory) => !isRevoked(directory)),
        })));
      });
      let sessionDirectoriesRemoved = 0;
      for (const { grants, subject, directories, retained } of plan) {
        if (retained.length === directories.length) continue;
        sessionDirectoriesRemoved += directories.length - retained.length;
        if (retained.length === 0) grants.delete(subject);
        else grants.set(subject, retained);
      }
      if (sessionDirectoriesRemoved > 0) options.onSessionDirectoriesRevoked?.();
      // Turn grants die with their invocation; only session grants are durable sweep targets.
      return { sessionDirectoriesRemoved, turnDirectoriesRemoved: 0 };
    },
    createPermissionContext(
      context: PluginToolInvocationContext,
      base: PluginSurfacePermissionBase,
    ): ToolPermissionContext {
      const subject = pluginPermissionGrantSubject(context);
      const turnAdditionalDirectories: string[] = [];
      const getAdditionalDirectories = (): readonly string[] => [
        ...options.readPersistedDirectories(),
        ...(sessionAdditionalDirectories.get(subject) ?? []),
        ...(context.ownPage ? pickedFolders.get(subject) ?? [] : []),
        ...turnAdditionalDirectories,
      ];

      return {
        ...base,
        additionalDirectories: getAdditionalDirectories(),
        getAdditionalDirectories,
        onTurnDirectoryGrant: (directory) => {
          if (!turnAdditionalDirectories.includes(directory)) {
            turnAdditionalDirectories.push(directory);
          }
        },
        onSessionDirectoryGrant: (directory) => addSessionDirectory(subject, directory),
      };
    },
  };
}

/** Expose the live scope so later workspace-removal IPC reaches the single boot-owned instance. */
let activePluginSurfacePermissionScope: PluginSurfacePermissionScope | undefined;

export function setActivePluginSurfacePermissionScope(
  scope: PluginSurfacePermissionScope | undefined,
): void {
  activePluginSurfacePermissionScope = scope;
}

export function getActivePluginSurfacePermissionScope():
  | PluginSurfacePermissionScope
  | undefined {
  return activePluginSurfacePermissionScope;
}
