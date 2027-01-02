import { vi } from "vitest";
import { normalizeSessionMetadata, type SessionMetadata } from "../../../memory/session-repository.js";
import { fakeLlmSettings } from "../../../shared/__tests__/fake-llm-settings.js";
import type { ToolRegistry } from "../../../tools/registry.js";
import { ConversationLoop, type ConversationLoopDeps } from "../../conversation-loop.js";
import type { LLMProvider } from "../../llm/types.js";
import { metadataIfReadable, type SessionMetadataRead } from "../../../memory/session-metadata-read.js";
import { storedMetadata } from "../../../__tests__/support/stored-metadata.js";

export function makeSubagentLoopDeps(
  toolRegistry: ToolRegistry,
  overrides: Partial<ConversationLoopDeps> = {},
): ConversationLoopDeps {
  return {
    settingsService: {
      get: () => fakeLlmSettings(),
      // Loop fixtures exercise turns, not the post-answer suggestion call, so keep it off.
      getSaved: (key: string) => (key === "features" ? { suggestedRepliesEnabled: false } : fakeLlmSettings()),
      onChanged: () => () => undefined,
      getSecret: () => "test-key",
    },
    systemPromptBuilder: {
      build: () => "system",
      setToolScope: () => undefined,
      setOriginSource: () => undefined,
      setActiveSessionId: () => undefined,
      // Child runs require a separate prompt builder rather than sharing parent state.
      createIsolated: () => ({
        build: () => "system",
        setToolScope: () => undefined,
        setOriginSource: () => undefined,
        setActiveSessionId: () => undefined,
      }),
    },
    toolRegistry,
    memoryManager: {
      sessions: {
        saveSession: () => Promise.resolve(),
        readSessionMetadataStrict: () => storedMetadata(null),
        listSessions: () => [],
      },
    },
    ...overrides,
  } as unknown as ConversationLoopDeps;
}

export function patchLoopProvider(provider: LLMProvider) {
  const hasProviderSpy = vi
    .spyOn(ConversationLoop.prototype as unknown as { hasProvider: () => boolean }, "hasProvider")
    .mockReturnValue(true);
  const refreshProviderSpy = vi
    .spyOn(ConversationLoop.prototype as unknown as { refreshProvider: () => Promise<void> }, "refreshProvider")
    .mockImplementation(async function (this: ConversationLoop) {
      (this as { provider: LLMProvider | null }).provider = provider;
    });
  return { hasProviderSpy, refreshProviderSpy };
}

export function makeChildMetadataStore(beforeSave?: (id: string, data: SessionMetadata) => Promise<void>) {
  const records = new Map<string, SessionMetadata>();
  const store = {
    async saveSessionMetadata(id: string, data: SessionMetadata) {
      if (beforeSave) await beforeSave(id, data);
      records.set(id, normalizeSessionMetadata({ ...data }));
    },
    readSessionMetadataStrict(id: string): SessionMetadataRead {
      const metadata = records.get(id);
      return metadata ? { metadata } : { failure: "missing" as const };
    },
    async updateSessionMetadata(id: string, edit: (current: SessionMetadata | null) => SessionMetadata | undefined) {
      const next = edit(metadataIfReadable(store.readSessionMetadataStrict(id)));
      if (next) await store.saveSessionMetadata(id, next);
    },
  };
  return store;
}
