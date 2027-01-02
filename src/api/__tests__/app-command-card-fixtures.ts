// A host with two sidebar conversations, one extra project root and one plugin, plus the desktop mutation port over it.
// Tests edit the returned state to change a target between the card and the change.
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { vi } from "vitest";
import type { IpcDeps } from "../../ipc/types.js";
import { writePermissionSettings } from "../../permissions/permission-settings-store.js";
import { aveHome, ensureAveHomePrivate } from "../../shared/ave-home.js";
import { migrateAveHomeConfiguration } from "../../shared/ave-home-configuration.js";
import type { AppCommandMutationPort } from "../app-command-cards.js";
import { storedMetadata } from "../../__tests__/support/stored-metadata.js";

export const FIRST = "0f2c1a3e-1b2c-4d5e-8f90-a1b2c3d4e5f6";
export const SECOND = "1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d";
export const ROUTINE = "2b3c4d5e-6f7a-4b2c-9d3e-4f5a6b7c8d9e";
export const MISSING = "3c4d5e6f-7a8b-4c3d-8e4f-5a6b7c8d9e0f";

export interface CardHostState {
  conversations: Map<string, { title: string; modifiedAt: Date; archivedAt?: string; sessionKind?: string }>;
  schedules: Map<string, string[]>;
  busy: Set<string>;
  system: { projectLabels: Record<string, string>; pinnedProjectRoots: string[]; archivedProjectRoots: string[] };
  counts: { streamingSessions: number; pathGrants: number; routines: number; detachableSessions: number };
  plugin: { id: string; name: string; version: string; enabled: boolean; enableKept?: boolean; installed: boolean };
}

/** Protects the test home, registers `<parent>/alice-app` as an additional project root and returns its path. */
export async function registerExtraRoot(home: string): Promise<string> {
  const root = join(dirname(home), "alice-app");
  mkdirSync(root, { recursive: true });
  migrateAveHomeConfiguration(aveHome(), ensureAveHomePrivate(aveHome()));
  await writePermissionSettings({ additionalDirectories: [root] });
  return root;
}

/** The host's record of one conversation, for a test to edit. */
export function conversationRow(state: CardHostState, id: string) {
  const row = state.conversations.get(id);
  if (!row) throw new Error(`no conversation ${id}`);
  return row;
}

export function cardHost() {
  const state: CardHostState = {
    conversations: new Map([
      [FIRST, { title: "Quarterly plan", modifiedAt: new Date(Date.UTC(2026, 0, 2)) }],
      [SECOND, { title: "Release notes", modifiedAt: new Date(Date.UTC(2026, 0, 3)) }],
      [ROUTINE, { title: "Nightly digest", modifiedAt: new Date(Date.UTC(2026, 0, 4)), sessionKind: "routine" }],
    ]),
    schedules: new Map([[FIRST, ["sched-b", "sched-a"]]]),
    busy: new Set(),
    system: { projectLabels: {}, pinnedProjectRoots: [], archivedProjectRoots: [] },
    counts: { streamingSessions: 0, pathGrants: 2, routines: 1, detachableSessions: 3 },
    plugin: { id: "notes-sync", name: "Notes Sync", version: "1.2.0", enabled: true, installed: true },
  };
  const updateSessionRowFields = vi.fn(async (id: string, fields: { archived?: boolean }) => {
    const row = state.conversations.get(id);
    if (row && fields.archived) row.archivedAt = "2026-01-05T00:00:00.000Z";
  });
  const sessions = {
    hasSessionMetadataFile: (id: string) => state.conversations.has(id),
    loadSession: (id: string) => (state.conversations.has(id) ? [] : null),
    readSessionMetadataStrict: (id: string) => {
      const row = state.conversations.get(id);
      return storedMetadata(row ? { title: row.title, sessionKind: row.sessionKind } : null);
    },
    getSessionListEntry: (id: string) => {
      const row = state.conversations.get(id);
      return row ? { id, title: row.title, modifiedAt: row.modifiedAt, archivedAt: row.archivedAt, sessionKind: row.sessionKind ?? "main" } : undefined;
    },
    updateSessionRowFields,
  };
  const send = vi.fn();
  const window = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send } };
  const ipc = {
    memoryManager: { sessions },
    routinesStore: { listChatScheduleIds: (id: string) => state.schedules.get(id) ?? [] },
    settingsService: {
      get: (name: string) => (name === "system" ? state.system : undefined),
      patch: vi.fn(async (partial: { system?: Partial<CardHostState["system"]> }) => {
        Object.assign(state.system, partial.system);
      }),
    },
    pluginRuntime: {
      listPluginCards: () => (state.plugin.installed ? [{ id: state.plugin.id, name: state.plugin.name, version: state.plugin.version, loadStatus: "loaded", enableKept: state.plugin.enableKept }] : []),
      isPluginEnabled: (id: string) => id === state.plugin.id && state.plugin.enabled,
    },
    toolRegistry: {},
    getMainWindow: () => window,
    getAppWindows: () => [window],
  } as unknown as IpcDeps;
  const port = {
    deleteConversations: vi.fn(async (ids: readonly string[]) => ids.map((sessionId) => {
      state.conversations.delete(sessionId);
      return { sessionId, ok: true as const, wasLoaded: false };
    })),
    isConversationHeldByTurn: (id: string) => state.busy.has(id),
    previewRemoveRoot: vi.fn(async () => ({ ok: true as const, counts: { ...state.counts } })),
    removeWorkspaceRoot: vi.fn(async (root: string) => ({ result: { ok: true as const, removed: root, roots: [], prunedGrants: 0 } })),
    setPluginEnabled: vi.fn(async (pluginId: unknown, enabled: unknown) => {
      state.plugin.enabled = enabled as boolean;
      return { ok: true as const, pluginId: pluginId as string, enabled: enabled as boolean };
    }),
    uninstallPlugin: vi.fn(async () => {
      state.plugin.installed = false;
      return { ok: true };
    }),
  } satisfies AppCommandMutationPort;
  return { state, ipc, port, send, updateSessionRowFields };
}
