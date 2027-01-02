// The command table is the external allowlist: unknown ids, app-only rows and bad arguments are refused before any handler.
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { setupCommittedAveHome } from "../../__tests__/support/committed-ave-home.js";
import { answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";
import { createLocalApi, type ExternalMutationApprover } from "../local-api.js";
import { trackPermissionEvents } from "../../__tests__/support/permission-events.js";
import { permissionLogDigestId } from "../../lib/permission-log.js";
import type { ConversationCommandPort } from "../../main/conversation-command-port.js";
import type { IpcDeps } from "../../ipc/types.js";
import { CHANNELS, PERMISSIONS } from "../../contract/app-contract.js";
import { registeredWorkspaceRoots } from "../../permissions/workspace-authorized-roots.js";
import { projectRootKey } from "../../shared/project-identity.js";
import { APP_SETTING_KEYS } from "../../contract/app-commands.js";
import { containsSecuritySettings } from "../../shared/security-settings.js";
import { DEFAULT_SETTINGS } from "../../data/settings-defaults.js";
import { mergeLlmPatch } from "../../data/settings-normalization.js";
import type { LLMSettings, LLMSettingsPatch } from "../../data/settings-store.js";
import { judgeModelCatalogFrom } from "../../permissions/judge/judge-model-catalog.js";
import { selectedReviewerRouteState } from "../../permissions/judge/reviewer-route-identity.js";
import { permissionSettingsPath, readJudgeStoredModels, setJudgeSettingsPersist } from "../../permissions/permission-settings-store.js";
import { canonicalStringify } from "../../shared/canonical-json.js";
import { getLlmVendorSettings } from "../../shared/llm-vendor-defaults.js";
import { storedMetadata } from "../../__tests__/support/stored-metadata.js";

const broadcastSettingsSnapshot = vi.fn(async () => undefined);
const applySettingsPatchFromMain = vi.fn(async (_partial: unknown): Promise<unknown> => ({}));
/** The desktop Settings pipeline, as main.ts hands it to the local API. */
const settingsPort = { applyPatch: applySettingsPatchFromMain, broadcast: broadcastSettingsSnapshot };

const permissionEvents = trackPermissionEvents();

// A protected home with a committed configuration boundary, provisioned the way the host does it at boot: on Windows the
// configuration reads refuse a home whose protection is unverified, such as a bare temp folder.
setupCommittedAveHome("app-command-home-");

const conversationCommandPort: ConversationCommandPort = {
  execute: async () => ({ ok: false, error: "not-exercised" }),
};

function makeIpc(overrides: Record<string, unknown> = {}): IpcDeps {
  return {
    conversationLoop: { getSessionId: () => "session-1", permissionManager: { getMode: () => "acceptEdits" } },
    memoryManager: { sessions: { listSessionsPage: () => [] } },
    ...overrides,
  } as unknown as IpcDeps;
}

describe("app command runner — allowlist", () => {
  it("refuses an id that is not a row, even a real channel name", async () => {
    const api = createLocalApi({ ipc: makeIpc(), conversationCommandPort });
    expect(await api.run({ command: "ave:chat:session-delete", origin: "local-api" })).toEqual({ ok: false, error: "command-unknown" });
    expect(await api.run({ command: "permission.add-rule", origin: "local-api" })).toEqual({ ok: false, error: "command-unknown" });
  });

  it("refuses an app-only row with the place in Ave", async () => {
    const api = createLocalApi({ ipc: makeIpc(), conversationCommandPort });
    const result = await api.run({ command: "routine.list", origin: "cli" });
    expect(result).toMatchObject({ ok: false, error: "change-in-app" });
    expect(result.ok ? "" : result.where).toMatch(/Routines/);
  });

  it("refuses unknown, missing and mistyped arguments before the handler", async () => {
    const getMode = vi.fn(() => "plan");
    const api = createLocalApi({ ipc: makeIpc({ conversationLoop: { getSessionId: () => "s", permissionManager: { getMode } } }), conversationCommandPort });
    expect(await api.run({ command: "permission.mode", args: { verbose: true }, origin: "cli" }))
      .toEqual({ ok: false, error: "invalid-args", message: "unknown argument: verbose" });
    expect(await api.run({ command: "conversation.show", args: {}, origin: "cli" }))
      .toEqual({ ok: false, error: "invalid-args", message: "missing argument: id" });
    expect(await api.run({ command: "conversation.list", args: { limit: "5" }, origin: "cli" }))
      .toEqual({ ok: false, error: "invalid-args", message: "limit must be a number" });
    expect(await api.run({ command: "permission.mode", args: [], origin: "cli" }))
      .toEqual({ ok: false, error: "invalid-args", message: "args must be an object" });
    expect(getMode).not.toHaveBeenCalled();
  });

  it("refuses a smuggled renderer origin", async () => {
    const api = createLocalApi({ ipc: makeIpc(), conversationCommandPort });
    expect(await api.run({ command: "permission.mode", origin: "renderer" as never })).toEqual({ ok: false, error: "origin-unsupported" });
  });
});

describe("app command runner — reads", () => {
  it("lists conversations with the declared filters mapped onto the sidebar query", async () => {
    const listSessionsPage = vi.fn(() => []);
    const api = createLocalApi({ ipc: makeIpc({ memoryManager: { sessions: { listSessionsPage } } }), conversationCommandPort });
    const result = await api.run({ command: "conversation.list", args: { limit: 3, project: "/work/app" }, origin: "cli" });
    expect(result).toEqual({ ok: true, data: { current: "session-1", sessions: [] } });
    expect(listSessionsPage).toHaveBeenCalledTimes(1);
  });

  it("shows a conversation as text messages only", async () => {
    const loadSession = vi.fn(() => [
      { role: "user", content: "hello", meta: { createdAt: Date.UTC(2026, 0, 2) } },
      { role: "assistant", content: "hi" },
      { role: "tool_result", content: "secret file body", toolUseId: "t1" },
    ]);
    const api = createLocalApi({
      ipc: makeIpc({ memoryManager: { sessions: { loadSession, readSessionMetadataStrict: () => storedMetadata({ title: "Greeting" }) } } }),
      conversationCommandPort,
    });
    const result = await api.run({ command: "conversation.show", args: { id: "0f2c1a3e-1b2c-4d5e-8f90-a1b2c3d4e5f6" }, origin: "cli" });
    expect(result.ok).toBe(true);
    const data = (result as { data: { messages: { role: string; text: string }[] } }).data;
    expect(data.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(JSON.stringify(data)).not.toContain("secret file body");
  });

  it("answers not-found for a conversation that does not exist", async () => {
    const api = createLocalApi({
      ipc: makeIpc({ memoryManager: { sessions: { loadSession: () => null } } }),
      conversationCommandPort,
    });
    expect(await api.run({ command: "conversation.show", args: { id: "0f2c1a3e-1b2c-4d5e-8f90-a1b2c3d4e5f6" }, origin: "cli" }))
      .toEqual({ ok: false, error: "not-found" });
  });
});

describe("app command runner — project and skill reads", () => {
  it("lists registered roots with the sidebar's label, pin and archive state", async () => {
    const [defaultRoot] = registeredWorkspaceRoots();
    const key = projectRootKey(defaultRoot.path) as string;
    const system = { projectLabels: { [key]: "Home base" }, pinnedProjectRoots: [defaultRoot.path], archivedProjectRoots: [] };
    const api = createLocalApi({ ipc: makeIpc({ settingsService: { get: (name: string) => (name === "system" ? system : undefined) } }), conversationCommandPort });
    expect(await api.run({ command: "project.list", origin: "cli" })).toEqual({
      ok: true,
      data: {
        defaultRoot: defaultRoot.path,
        projects: [{ root: defaultRoot.path, isDefault: true, label: "Home base", pinned: true, archived: false }],
      },
    });
  });

  it("lists skills with their source and nothing about plugin generations", async () => {
    const listCatalogSync = vi.fn(() => [
      { name: "review", description: "Review a diff", triggers: [] },
      { name: "deploy", description: "Ship it", triggers: [], pluginOwner: { pluginId: "ops", pluginVersion: "1.0.0", generationId: "g1", localId: "l", fingerprint: "f" } },
      { name: "docs", description: "Docs", triggers: [], mcpOrigin: { serverId: "wiki", uri: "skill://docs" } },
    ]);
    const ipc = makeIpc({
      skillStore: { listCatalogSync },
      conversationLoop: { getSessionId: () => "s", getSessionProjectRoot: () => "/work/app" },
    });
    const api = createLocalApi({ ipc, conversationCommandPort });
    const result = await api.run({ command: "plugin.skills", origin: "cli" });
    expect(result).toEqual({ ok: true, data: { skills: [
      { name: "review", description: "Review a diff", source: "ave" },
      { name: "deploy", description: "Ship it", source: "plugin:ops" },
      { name: "docs", description: "Docs", source: "mcp:wiki" },
    ] } });
    expect(listCatalogSync).toHaveBeenCalledWith("/work/app");
    expect(JSON.stringify(result)).not.toContain("fingerprint");
  });
});

const CONVERSATION = "0f2c1a3e-1b2c-4d5e-8f90-a1b2c3d4e5f6";

/** A memory store holding one sidebar conversation, a routine conversation, and a window that records broadcasts. */
function conversationIpc(meta: Record<string, { sessionKind?: string; title?: string }> = { [CONVERSATION]: { title: "Old title" } }) {
  const updateSessionRowFields = vi.fn(async (_id: string, _fields: Record<string, unknown>) => undefined);
  const send = vi.fn();
  const starred: { sessionId: string; messageIndex: number; role: string; text: string }[] = [];
  const starredStore = {
    add: vi.fn((entry: (typeof starred)[number]) => { starred.push(entry); return { ...entry, id: "s1", starredAt: "now" }; }),
    removeBySessionAndIndex: vi.fn((sessionId: string, index: number) => {
      const at = starred.findIndex((entry) => entry.sessionId === sessionId && entry.messageIndex === index);
      if (at !== -1) starred.splice(at, 1);
      return at !== -1;
    }),
  };
  const ipc = makeIpc({
    memoryManager: {
      sessions: {
        hasSessionMetadataFile: (id: string) => id in meta,
        loadSession: () => null,
        readSessionMetadataStrict: (id: string) => storedMetadata(meta[id]),
        updateSessionRowFields,
      },
    },
    starredStore,
    getAppWindows: () => [{ isDestroyed: () => false, webContents: { isDestroyed: () => false, send } }],
  });
  return { ipc, updateSessionRowFields, send, starred, starredStore };
}

describe("app command runner — conversation writes", () => {
  it("renames with the sidebar's title rules and tells windows to refetch", async () => {
    const { ipc, updateSessionRowFields, send } = conversationIpc();
    const api = createLocalApi({ ipc, conversationCommandPort });
    expect(await api.run({ command: "conversation.rename", args: { id: CONVERSATION, title: "  New\ntitle " }, origin: "cli" }))
      .toEqual({ ok: true, data: { id: CONVERSATION, title: "New title" } });
    expect(updateSessionRowFields).toHaveBeenCalledWith(CONVERSATION, { title: "New title" });
    expect(send).toHaveBeenCalledWith(CHANNELS.chat.sessionsChanged, undefined);
    expect(await api.run({ command: "conversation.rename", args: { id: CONVERSATION, title: " \u2028 " }, origin: "cli" }))
      .toEqual({ ok: false, error: "empty-title" });
  });

  it("does not take a conversation whose record cannot be read for one of the sidebar's", async () => {
    const { ipc, updateSessionRowFields } = conversationIpc();
    ipc.memoryManager.sessions.readSessionMetadataStrict = () => ({ failure: "locked" });
    const api = createLocalApi({ ipc, conversationCommandPort });
    expect(await api.run({ command: "conversation.rename", args: { id: CONVERSATION, title: "New" }, origin: "cli" }))
      .toEqual({ ok: false, error: "session-unreadable" });
    expect(updateSessionRowFields).not.toHaveBeenCalled();
  });

  it("marks read and unread, and restores from the archive", async () => {
    const { ipc, updateSessionRowFields } = conversationIpc();
    const api = createLocalApi({ ipc, conversationCommandPort });
    await api.run({ command: "conversation.mark-unread", args: { id: CONVERSATION }, origin: "cli" });
    await api.run({ command: "conversation.mark-read", args: { id: CONVERSATION }, origin: "cli" });
    await api.run({ command: "conversation.unarchive", args: { id: CONVERSATION }, origin: "cli" });
    expect(updateSessionRowFields.mock.calls.map(([, fields]) => fields)).toEqual([
      { unreadSince: expect.any(String) },
      { unreadSince: null },
      { archivedAt: null },
    ]);
  });

  it("pins as the sidebar does (a session-level star) and unpins", async () => {
    const { ipc, starred, send } = conversationIpc();
    const api = createLocalApi({ ipc, conversationCommandPort });
    expect(await api.run({ command: "conversation.pin", args: { id: CONVERSATION }, origin: "cli" }))
      .toEqual({ ok: true, data: { id: CONVERSATION, pinned: true } });
    expect(starred).toEqual([{ sessionId: CONVERSATION, messageIndex: -1, role: "session", text: "Old title" }]);
    await api.run({ command: "conversation.unpin", args: { id: CONVERSATION }, origin: "cli" });
    expect(starred).toEqual([]);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("leaves one audit row per write, without titles or arguments", async () => {
    const { ipc } = conversationIpc();
    const api = createLocalApi({ ipc, conversationCommandPort });
    await api.run({ command: "conversation.rename", args: { id: CONVERSATION, title: "Quarterly plan" }, origin: "local-api", caller: { claimedAgent: "claude-code", claimedTitle: "tidy the sidebar", via: "mcp" } });
    await api.run({ command: "conversation.rename", args: { id: CONVERSATION, title: " " }, origin: "cli", caller: { claimedAgent: "two words", via: "cli" } });
    await api.run({ command: "permission.mode", origin: "cli" });
    const rows = permissionEvents().filter((row) => row.event.startsWith("external_command_"));
    expect(rows).toEqual([
      expect.objectContaining({ event: "external_command_applied", command: "conversation.rename", origin: "local-api", via: "mcp", claimedAgent: "claude-code", sessionId: CONVERSATION, outcome: "ok" }),
      expect.objectContaining({ event: "external_command_refused", command: "conversation.rename", origin: "cli", via: "cli", claimedAgent: undefined, sessionId: CONVERSATION, outcome: "empty-title" }),
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/Quarterly|tidy the sidebar|two words/);
  });

  it("audits refusals before any route, and a route that throws", async () => {
    const { ipc, updateSessionRowFields } = conversationIpc();
    updateSessionRowFields.mockRejectedValueOnce(new Error("disk full"));
    const api = createLocalApi({ ipc, conversationCommandPort });
    await api.run({ command: "plugin.enable", origin: "cli" });
    await api.run({ command: "project.add", origin: "cli" });
    await api.run({ command: "conversation.delete-all", origin: "cli" });
    await api.run({ command: "not a token/../x", origin: "cli" });
    await expect(api.run({ command: "conversation.mark-read", args: { id: CONVERSATION }, origin: "cli" })).rejects.toThrow("disk full");
    const rows = permissionEvents().filter((row) => row.event.startsWith("external_command_"));
    expect(rows).toEqual([
      expect.objectContaining({ event: "external_command_refused", command: "plugin.enable", outcome: "change-in-app" }),
      expect.objectContaining({ event: "external_command_refused", command: "project.add", outcome: "change-in-app" }),
      expect.objectContaining({ event: "external_command_refused", requestedCommand: "conversation_delete_all", outcome: "command-unknown" }),
      expect.objectContaining({ event: "external_command_refused", requestedCommand: undefined, outcome: "command-unknown" }),
      expect.objectContaining({ event: "external_command_refused", command: "conversation.mark-read", sessionId: CONVERSATION, outcome: "internal-error" }),
    ]);
  });

  it("touches only sidebar conversations", async () => {
    const routine = "1f2c1a3e-1b2c-4d5e-8f90-a1b2c3d4e5f6";
    const { ipc, updateSessionRowFields, starredStore, send } = conversationIpc({ [routine]: { sessionKind: "routine" } });
    const api = createLocalApi({ ipc, conversationCommandPort });
    expect(await api.run({ command: "conversation.rename", args: { id: routine, title: "x" }, origin: "cli" }))
      .toMatchObject({ ok: false, error: "change-in-app" });
    expect(await api.run({ command: "conversation.pin", args: { id: `sub-abc-${CONVERSATION}` }, origin: "cli" }))
      .toEqual({ ok: false, error: "not-found" });
    expect(await api.run({ command: "conversation.mark-read", args: { id: CONVERSATION }, origin: "cli" }))
      .toEqual({ ok: false, error: "not-found" });
    expect(await api.run({ command: "conversation.rename", args: { id: "../../etc", title: "x" }, origin: "cli" }))
      .toEqual({ ok: false, error: "not-found" });
    expect(updateSessionRowFields).not.toHaveBeenCalled();
    expect(starredStore.add).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

describe("app command runner — project preference writes", () => {
  function projectIpc(system: Record<string, unknown>) {
    let current = { ...system };
    const patch = vi.fn(async (partial: { system: Record<string, unknown> }) => {
      current = { ...current, ...partial.system };
      return {};
    });
    const ipc = makeIpc({ settingsService: { get: (name: string) => (name === "system" ? current : undefined), patch } });
    return { ipc, patch, read: () => current };
  }

  it("pins, labels and unarchives a registered root, patching only that field and broadcasting", async () => {
    const [{ path }] = registeredWorkspaceRoots();
    const key = projectRootKey(path) as string;
    const { ipc, patch, read } = projectIpc({ pinnedProjectRoots: [], archivedProjectRoots: [path], projectLabels: { other: "Keep" }, localApiServer: true });
    const api = createLocalApi({ ipc, conversationCommandPort, settings: settingsPort });

    expect(await api.run({ command: "project.pin", args: { root: path }, origin: "cli" })).toEqual({ ok: true, data: { root: path, pinned: true } });
    expect(await api.run({ command: "project.edit", args: { root: path, label: "  Home  " }, origin: "cli" })).toEqual({ ok: true, data: { root: path, label: "Home" } });
    expect(await api.run({ command: "project.unarchive", args: { root: path }, origin: "cli" })).toEqual({ ok: true, data: { root: path, archived: false } });
    expect(patch.mock.calls.map(([partial]) => partial)).toEqual([
      { system: { pinnedProjectRoots: [path] } },
      { system: { projectLabels: { other: "Keep", [key]: "Home" } } },
      { system: { archivedProjectRoots: [] } },
    ]);
    expect(broadcastSettingsSnapshot).toHaveBeenCalledTimes(3);

    // Pinning twice keeps one entry; an empty label clears back to the derived name.
    await api.run({ command: "project.pin", args: { root: path }, origin: "cli" });
    expect(read().pinnedProjectRoots).toEqual([path]);
    await api.run({ command: "project.edit", args: { root: path, label: " " }, origin: "cli" });
    expect(read().projectLabels).toEqual({ other: "Keep" });
    await api.run({ command: "project.unpin", args: { root: path }, origin: "cli" });
    expect(read().pinnedProjectRoots).toEqual([]);
    expect(read().localApiServer).toBe(true);
  });

  it("answers with the stored label, refuses a label the store would cut, and a pin past the cap", async () => {
    const [{ path }] = registeredWorkspaceRoots();
    const key = projectRootKey(path) as string;
    const { ipc, patch } = projectIpc({ projectLabels: {}, pinnedProjectRoots: Array.from({ length: 200 }, (_, i) => `/elsewhere/p${i}`) });
    const api = createLocalApi({ ipc, conversationCommandPort, settings: settingsPort });
    expect(await api.run({ command: "project.edit", args: { root: path, label: "x".repeat(61) }, origin: "cli" }))
      .toEqual({ ok: false, error: "invalid-args", message: "label must be at most 60 characters" });
    expect(await api.run({ command: "project.pin", args: { root: path }, origin: "cli" }))
      .toMatchObject({ ok: false, error: "limit-reached" });
    expect(patch).not.toHaveBeenCalled();
    // The store's own normalization decides what is answered.
    patch.mockImplementationOnce(async () => {
      const current = ipc.settingsService.get("system") as unknown as Record<string, unknown>;
      current.projectLabels = { [key]: "stored as normalized" };
      return {};
    });
    expect(await api.run({ command: "project.edit", args: { root: path, label: "x".repeat(60) }, origin: "cli" }))
      .toEqual({ ok: true, data: { root: path, label: "stored as normalized" } });
  });

  it("audits which project a write named, as a digest, never the path or label", async () => {
    const [{ path }] = registeredWorkspaceRoots();
    const { ipc } = projectIpc({ projectLabels: {} });
    const api = createLocalApi({ ipc, conversationCommandPort, settings: settingsPort });
    await api.run({ command: "project.edit", args: { root: path, label: "Secret client" }, origin: "cli" });
    const rows = permissionEvents().filter((row) => row.event.startsWith("external_command_"));
    expect(rows).toEqual([expect.objectContaining({ command: "project.edit", projectKey: permissionLogDigestId(projectRootKey(path) as string), outcome: "ok" })]);
    expect(JSON.stringify(rows)).not.toContain("Secret client");
    expect(JSON.stringify(rows)).not.toContain(path);
  });

  it("refuses a folder that is not a registered project", async () => {
    const { ipc, patch } = projectIpc({});
    const api = createLocalApi({ ipc, conversationCommandPort, settings: settingsPort });
    expect(await api.run({ command: "project.pin", args: { root: "/definitely/not/a/project" }, origin: "cli" })).toEqual({ ok: false, error: "not-found" });
    expect(patch).not.toHaveBeenCalled();
  });
});

describe("app command runner — settings", () => {
  function settingsIpc() {
    const sections: Record<string, Record<string, unknown>> = {
      appearance: { mode: "system", language: "en", zoomLevel: 0 },
      chat: { autoCompact: true, systemPrompt: "secret instructions" },
      features: { automaticSkillMemory: true, osToolSandbox: true },
      llm: { provider: "claude", vendors: { claude: { model: "claude-x" } } },
      system: { localApiServer: true },
    };
    applySettingsPatchFromMain.mockReset();
    applySettingsPatchFromMain.mockImplementation(async (partial: unknown) => {
      for (const [section, fields] of Object.entries(partial as Record<string, Record<string, unknown>>)) {
        sections[section] = { ...sections[section], ...fields };
      }
      return {};
    });
    return makeIpc({ settingsService: { get: (name: string) => sections[name] } });
  }

  it("lists readable and writable keys; the provider is readable only and the model writable under its condition", async () => {
    const api = createLocalApi({ ipc: settingsIpc(), conversationCommandPort, settings: settingsPort });
    const result = await api.run({ command: "settings.keys", origin: "cli" });
    const data = (result as { data: { readable: string[]; writable: string[]; conditions: Record<string, string> } }).data;
    expect(data.readable).toEqual(expect.arrayContaining(["appearance.mode", "llm.model", "llm.provider", "features.automaticSkillMemory"]));
    expect(data.writable).toContain("appearance.mode");
    expect(data.writable).toContain("llm.model");
    expect(data.writable).not.toContain("llm.provider");
    expect(Object.keys(data.conditions)).toEqual(["llm.model"]);
    expect(data.conditions["llm.model"]).toMatch(/reviewer/);
  });

  it("never lists a security, permission, system or prompt setting", () => {
    for (const entry of APP_SETTING_KEYS) {
      expect(containsSecuritySettings({ [entry.section]: { [entry.field]: true } }), entry.key).toBe(false);
      expect(["system", "permissions", "mcp", "pluginConfigs", "marketplace"]).not.toContain(entry.section);
      expect(entry.key).not.toMatch(/systemPrompt|judge|apiKey|secret|sandbox|egress/i);
    }
  });

  it("reads one key or all readable keys, and nothing else", async () => {
    const api = createLocalApi({ ipc: settingsIpc(), conversationCommandPort, settings: settingsPort });
    expect(await api.run({ command: "settings.get", args: { key: "llm.model" }, origin: "cli" }))
      .toEqual({ ok: true, data: { settings: { "llm.model": "claude-x" } } });
    const all = await api.run({ command: "settings.get", origin: "cli" });
    expect(Object.keys((all as { data: { settings: object } }).data.settings)).toEqual(APP_SETTING_KEYS.map((entry) => entry.key));
    expect(JSON.stringify(all)).not.toContain("secret instructions");
    expect(await api.run({ command: "settings.get", args: { key: "chat.systemPrompt" }, origin: "cli" }))
      .toMatchObject({ ok: false, error: "change-in-app" });
  });

  it("writes one leaf through the Settings pipeline and returns the stored value", async () => {
    const api = createLocalApi({ ipc: settingsIpc(), conversationCommandPort, settings: settingsPort });
    expect(await api.run({ command: "settings.set", args: { key: "appearance.mode", value: "dark" }, origin: "cli" }))
      .toEqual({ ok: true, data: { key: "appearance.mode", value: "dark" } });
    expect(await api.run({ command: "settings.set", args: { key: "chat.autoCompact", value: false }, origin: "cli" }))
      .toEqual({ ok: true, data: { key: "chat.autoCompact", value: false } });
    expect(applySettingsPatchFromMain.mock.calls.map(([partial]) => partial)).toEqual([
      { appearance: { mode: "dark" } },
      { chat: { autoCompact: false } },
    ]);
  });

  it("refuses bad values, read-only keys and unlisted keys without writing", async () => {
    const api = createLocalApi({ ipc: settingsIpc(), conversationCommandPort, settings: settingsPort });
    expect(await api.run({ command: "settings.set", args: { key: "appearance.zoomLevel", value: 99 }, origin: "cli" }))
      .toEqual({ ok: false, error: "invalid-args", message: "appearance.zoomLevel must be an integer from -8 to 8" });
    expect(await api.run({ command: "settings.set", args: { key: "appearance.mode", value: { mode: "dark", extra: 1 } }, origin: "cli" }))
      .toMatchObject({ ok: false, error: "invalid-args" });
    expect(await api.run({ command: "settings.set", args: { key: "llm.provider", value: "openai" }, origin: "cli" }))
      .toEqual({ ok: false, error: "change-in-app", where: "Change it in Settings › Model in Ave." });
    for (const key of ["system.localApiServer", "features.osToolSandbox", "chat.systemPrompt", "permissions.mode", "appearance"]) {
      expect(await api.run({ command: "settings.set", args: { key, value: false }, origin: "cli" }), key)
        .toMatchObject({ ok: false, error: "change-in-app" });
    }
    expect(applySettingsPatchFromMain).not.toHaveBeenCalled();
  });

  it("refuses settings writes on the headless host, which has no Settings pipeline", async () => {
    const api = createLocalApi({ ipc: settingsIpc(), conversationCommandPort });
    expect(await api.run({ command: "settings.set", args: { key: "appearance.mode", value: "dark" }, origin: "cli" }))
      .toMatchObject({ ok: false, error: "unavailable" });
    expect(await api.run({ command: "settings.get", args: { key: "appearance.mode" }, origin: "cli" }))
      .toEqual({ ok: true, data: { settings: { "appearance.mode": "system" } } });
  });

  it("refuses turning automatic skill memory off from outside: it discards unreviewed evidence for good", async () => {
    const api = createLocalApi({ ipc: settingsIpc(), conversationCommandPort, settings: settingsPort });
    const result = await api.run({ command: "settings.set", args: { key: "features.automaticSkillMemory", value: false }, origin: "cli" });
    expect(result).toMatchObject({ ok: false, error: "change-in-app" });
    expect(result.ok ? "" : result.where).toMatch(/Settings › Chat.*discards/);
    expect(applySettingsPatchFromMain).not.toHaveBeenCalled();
  });

  it("refuses idle memory consolidation from outside: it starts paid model calls that send memories out", async () => {
    const api = createLocalApi({ ipc: settingsIpc(), conversationCommandPort, settings: settingsPort });
    const result = await api.run({ command: "settings.set", args: { key: "features.idleMemoryConsolidation", value: true }, origin: "cli" });
    expect(result).toMatchObject({ ok: false, error: "change-in-app" });
    expect(result.ok ? "" : result.where).toMatch(/Settings › Chat.*background model calls/);
    expect(applySettingsPatchFromMain).not.toHaveBeenCalled();
  });

  it("audits the allowlisted key a settings write named, never its value or an unlisted key", async () => {
    const api = createLocalApi({ ipc: settingsIpc(), conversationCommandPort, settings: settingsPort });
    await api.run({ command: "settings.set", args: { key: "appearance.mode", value: "dark" }, origin: "cli" });
    await api.run({ command: "settings.set", args: { key: "chat.systemPromptSecretish", value: "x" }, origin: "cli" });
    const rows = permissionEvents().filter((row) => row.event.startsWith("external_command_"));
    expect(rows).toEqual([
      expect.objectContaining({ command: "settings.set", settingKey: "appearance.mode", outcome: "ok" }),
      expect.objectContaining({ command: "settings.set", settingKey: "unlisted", outcome: "change-in-app" }),
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/dark|systemPromptSecretish/);
  });

  it("passes the Settings pipeline's own refusal through", async () => {
    const api = createLocalApi({ ipc: settingsIpc(), conversationCommandPort, settings: settingsPort });
    applySettingsPatchFromMain.mockResolvedValueOnce({ ok: false, error: "invalid-input" });
    expect(await api.run({ command: "settings.set", args: { key: "appearance.language", value: "ko" }, origin: "cli" }))
      .toEqual({ ok: false, error: "invalid-input" });
  });
});

describe("app command runner — chat model writes", () => {
  // The real settings shapes and the real reviewer derivation; only the Settings pipeline is a stand-in, applying the llm
  // merge the store applies.
  function chatModelIpc(llmOverrides: Partial<LLMSettings> = {}) {
    const sections: Record<string, unknown> = {
      llm: { ...structuredClone(DEFAULT_SETTINGS.llm), provider: "claude", ...llmOverrides },
      marketplace: structuredClone(DEFAULT_SETTINGS.marketplace),
    };
    applySettingsPatchFromMain.mockReset();
    applySettingsPatchFromMain.mockImplementation(async (partial: unknown) => {
      const llmPatch = (partial as { llm?: LLMSettingsPatch }).llm;
      if (llmPatch) sections.llm = mergeLlmPatch(sections.llm as LLMSettings, llmPatch, []);
      return {};
    });
    const ipc = makeIpc({ settingsService: { get: (name: string) => sections[name] } });
    return { ipc, llm: () => sections.llm as LLMSettings };
  }

  /**
   * Selects the reviewer with the Permissions page's own writer, through the configuration boundary. The writer accepts only
   * a model the picker offers for `pickerSettings`, the chat settings at the time the reviewer was chosen.
   */
  async function pinReviewer(model: string, pickerSettings: LLMSettings): Promise<string> {
    await setJudgeSettingsPersist({ model }, undefined, judgeModelCatalogFrom({ ...pickerSettings, installedProviderPresets: [] }));
    return readFileSync(permissionSettingsPath(), "utf8");
  }

  /** The chat settings with `vendor`'s saved model replaced, so the picker offers that model. */
  const withSavedModel = (llm: LLMSettings, vendor: "claude" | "openai", model: string): LLMSettings =>
    ({ ...llm, vendors: { ...llm.vendors, [vendor]: { ...getLlmVendorSettings(llm.vendors, vendor), model } } });

  const offeredFor = (llm: LLMSettings, vendor: "claude" | "openai") =>
    judgeModelCatalogFrom({ ...llm, installedProviderPresets: [] }).optionsFor(vendor);
  const reviewerState = (llm: LLMSettings) => canonicalStringify(selectedReviewerRouteState(llm, [], readJudgeStoredModels()));

  it("refuses while the chat model also runs the reviewer, and says why", async () => {
    const { ipc, llm } = chatModelIpc();
    const api = createLocalApi({ ipc, conversationCommandPort, settings: settingsPort });
    const target = offeredFor(llm(), "claude").find((model) => model !== getLlmVendorSettings(llm().vendors, "claude").model) as string;
    const result = await api.run({ command: "settings.set", args: { key: "llm.model", value: target }, origin: "cli" });
    expect(result).toMatchObject({ ok: false, error: "change-in-app", where: "Change it in Settings › Model in Ave." });
    expect(result.ok ? "" : result.message).toMatch(/also runs the permission reviewer.*Settings › Permissions/);
    expect(applySettingsPatchFromMain).not.toHaveBeenCalled();
  });

  it("changes only the chat model while a separate reviewer model is selected, and the reviewer route stays the same", async () => {
    const { ipc, llm } = chatModelIpc();
    const reviewerModel = offeredFor(llm(), "openai")[0] as string;
    const pinned = await pinReviewer(`openai/${reviewerModel}`, llm());
    const api = createLocalApi({ ipc, conversationCommandPort, settings: settingsPort });
    const target = offeredFor(llm(), "claude").find((model) => model !== getLlmVendorSettings(llm().vendors, "claude").model) as string;
    const before = reviewerState(llm());

    expect(await api.run({ command: "settings.set", args: { key: "llm.model", value: target }, origin: "cli" }))
      .toEqual({ ok: true, data: { key: "llm.model", value: target } });
    // Exactly the chat route's model: no provider, credential, endpoint or permission field rides along.
    expect(applySettingsPatchFromMain.mock.calls.map(([partial]) => partial)).toEqual([{ llm: { vendors: { claude: { model: target } } } }]);
    expect(getLlmVendorSettings(llm().vendors, "claude").model).toBe(target);
    expect(reviewerState(llm())).toBe(before);
    expect(JSON.parse(before)).toMatchObject({ reviewerModelAvailable: true });
    expect(readFileSync(permissionSettingsPath(), "utf8")).toBe(pinned);
  });

  it("refuses a change that would also move a selected reviewer model", async () => {
    // A reviewer model on the chat's own provider that the catalogue offers only because it is that provider's saved model:
    // changing the chat model would drop it from the catalogue and leave the reviewer unavailable.
    const { ipc, llm } = chatModelIpc({ vendors: { ...structuredClone(DEFAULT_SETTINGS.llm.vendors), claude: { ...getLlmVendorSettings(DEFAULT_SETTINGS.llm.vendors, "claude"), model: "claude-house-build" } } });
    await pinReviewer("claude/claude-house-build", llm());
    const api = createLocalApi({ ipc, conversationCommandPort, settings: settingsPort });
    const target = offeredFor(llm(), "claude").find((model) => model !== "claude-house-build") as string;
    const candidate = mergeLlmPatch(llm(), { vendors: { claude: { model: target } } }, []);
    // The comparison the runner makes does differ here.
    expect(reviewerState(candidate)).not.toBe(reviewerState(llm()));

    const result = await api.run({ command: "settings.set", args: { key: "llm.model", value: target }, origin: "cli" });
    expect(result).toMatchObject({ ok: false, error: "change-in-app" });
    expect(result.ok ? "" : result.message).toMatch(/permission reviewer's model or route/);
    expect(applySettingsPatchFromMain).not.toHaveBeenCalled();
  });

  it("accepts only a model the Models page offers for the current route", async () => {
    const { ipc, llm } = chatModelIpc();
    await pinReviewer(`openai/${offeredFor(llm(), "openai")[0]}`, llm());
    const api = createLocalApi({ ipc, conversationCommandPort, settings: settingsPort });
    expect(await api.run({ command: "settings.set", args: { key: "llm.model", value: "not-a-listed-model" }, origin: "cli" }))
      .toMatchObject({ ok: false, error: "invalid-args" });
    expect(await api.run({ command: "settings.set", args: { key: "llm.model", value: 4 }, origin: "cli" }))
      .toMatchObject({ ok: false, error: "invalid-args" });
    expect(applySettingsPatchFromMain).not.toHaveBeenCalled();
  });

  // Each case is otherwise a write the gate admits: a separate, available reviewer on another provider and a target the
  // Models page offers. Only the condition named in the case stands between it and the Settings pipeline.
  it.each<[string, Partial<LLMSettings>, { staleReviewer?: string; value?: string }, Record<string, unknown>]>([
    // Chosen while it was OpenAI's saved model, which has since changed: the picker no longer offers it.
    ["a selected reviewer model that is no longer offered", {}, { staleReviewer: "retired-reviewer-model" },
      { error: "change-in-app", message: expect.stringMatching(/reviewer model is not available/) }],
    ["a model the Models page does not offer", {}, { value: "not-a-listed-model" },
      { error: "invalid-args", message: expect.stringMatching(/must be one of the models offered for claude/) }],
    ["a retired chat provider", { retiredProvider: "copilot" }, {},
      { error: "change-in-app", message: expect.stringMatching(/provider is retired/) }],
    ["a chat on a marketplace provider preset", { provider: "openai-compatible", marketplaceProviderPresetId: "house-gateway" }, {},
      { error: "change-in-app", message: expect.stringMatching(/marketplace provider/) }],
  ])("refuses the chat model write for %s and sends nothing", async (_name, llmOverrides, { staleReviewer, value }, refusal) => {
    const { ipc, llm } = chatModelIpc(llmOverrides);
    if (staleReviewer) await pinReviewer(`openai/${staleReviewer}`, withSavedModel(llm(), "openai", staleReviewer));
    else await pinReviewer(`openai/${offeredFor(llm(), "openai")[0]}`, llm());
    const target = value ?? offeredFor(llm(), "claude").find((model) => model !== getLlmVendorSettings(llm().vendors, "claude").model) as string;
    const api = createLocalApi({ ipc, conversationCommandPort, settings: settingsPort });
    expect(await api.run({ command: "settings.set", args: { key: "llm.model", value: target }, origin: "cli" }))
      .toMatchObject({ ok: false, ...refusal });
    expect(applySettingsPatchFromMain).not.toHaveBeenCalled();
  });

  it("refuses while the chat runs on a subscription, or the settings cannot be read", async () => {
    const subscription = chatModelIpc({ activeChatRuntime: { kind: "subscription", provider: "claude-code" } });
    await pinReviewer(`openai/${offeredFor(subscription.llm(), "openai")[0]}`, subscription.llm());
    const target = offeredFor(subscription.llm(), "claude")[0] as string;
    let api = createLocalApi({ ipc: subscription.ipc, conversationCommandPort, settings: settingsPort });
    expect(await api.run({ command: "settings.set", args: { key: "llm.model", value: target }, origin: "cli" }))
      .toMatchObject({ ok: false, error: "change-in-app", message: expect.stringMatching(/subscription/) });

    const unreadable = chatModelIpc();
    writeFileSync(permissionSettingsPath(), "{ not json", { mode: 0o600 });
    api = createLocalApi({ ipc: unreadable.ipc, conversationCommandPort, settings: settingsPort });
    expect(await api.run({ command: "settings.set", args: { key: "llm.model", value: target }, origin: "cli" }))
      .toMatchObject({ ok: false, error: "change-in-app", message: expect.stringMatching(/could not be read/) });
    expect(applySettingsPatchFromMain).not.toHaveBeenCalled();
  });
});

describe("app command runner — approval-card command", () => {
  it("hands the caller claim and the caller's liveness to the approver", async () => {
    const approver = vi.fn<ExternalMutationApprover>(async () => ({ approved: false, outcome: "denied" }));
    const ipc = makeIpc({
      approvalGate: { requestAndWait: answeringRequestAndWait(() => ({ requestId: "x", choice: "allow-once" })) },
    });
    const api = createLocalApi({ ipc, conversationCommandPort, externalMutationApprover: approver });
    const gone = new AbortController();
    const result = await api.run({
      command: "permission.set-mode",
      args: { mode: "auto" },
      origin: "local-api",
      caller: { claimedAgent: "claude-code", claimedTitle: "speed up", via: "cli" },
      signal: gone.signal,
    });
    // How the card ended is for the audit row only: every transport gets the bare refusal from the runner itself.
    expect(result).toEqual({ ok: false, error: "external-mutation-denied" });
    expect(permissionEvents().filter((row) => row.event === "external_command_refused")).toEqual([
      expect.objectContaining({ command: "permission.set-mode", origin: "local-api", via: "cli", outcome: "external-mutation-denied", approvalOutcome: "denied" }),
    ]);
    expect(approver).toHaveBeenCalledWith({
      channel: PERMISSIONS.setMode,
      args: { mode: "auto" },
      origin: "local-api",
      caller: { claimedAgent: "claude-code", claimedTitle: "speed up", via: "cli" },
      signal: gone.signal,
    });
  });
});
