import { createCoreChannels } from "../core-command.js";
import { CHANNELS } from "../../contract/app-contract.js";
import type { IpcDeps } from "../types.js";
import { announceStateChange } from "../state-changes.js";

const PROMPTS_UPDATED = CHANNELS.prompts.updated;

function normalizePromptPatch(value: unknown): {
  id: string;
  name: string;
  description?: string;
  systemPromptAdd: string;
} | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.id !== "string" ||
    typeof raw.name !== "string" ||
    typeof raw.systemPromptAdd !== "string"
  ) {
    return null;
  }
  return {
    id: raw.id,
    name: raw.name,
    ...(typeof raw.description === "string" ? { description: raw.description } : {}),
    systemPromptAdd: raw.systemPromptAdd,
  };
}

export function registerPromptHandlers(deps: IpcDeps): void {
  const { personaPromptStore } = deps;
  const { handleCall } = createCoreChannels();
  const workspace = () => deps.conversationLoop?.getSessionProjectRoot?.() ?? undefined;

  handleCall(CHANNELS.prompts.list, [], async () => {
    const prompts = (await personaPromptStore?.list(workspace()) ?? []).map((prompt) => ({
      id: prompt.id,
      name: prompt.name,
      systemPromptAdd: prompt.systemPromptAdd,
      ...(prompt.origin ? { origin: prompt.origin } : {}),
    }));
    return { prompts, templates: personaPromptStore?.listTemplates(workspace()) ?? [] };
  });

  handleCall(CHANNELS.prompts.listSummaries, [], async () => {
    const prompts = (await personaPromptStore?.list(workspace()) ?? []).map((prompt) => ({
      id: prompt.id,
      name: prompt.name,
    }));
    return { prompts };
  });

  handleCall(CHANNELS.prompts.save, ["payload"], async ({ payload }: { payload?: unknown }) => {
    const prompt = normalizePromptPatch(payload);
    if (!prompt || !personaPromptStore) {
      return { ok: false, error: "invalid-persona-prompt" } as const;
    }
    try {
      const saved = await personaPromptStore.save(prompt);
      announceStateChange(deps, { change: "prompts" });
      return {
        ok: true,
        prompt: {
          id: saved.id,
          name: saved.name,
          systemPromptAdd: saved.systemPromptAdd,
        },
      } as const;
    } catch (err) {
      return { ok: false, error: (err as Error).message } as const;
    }
  });

  handleCall(CHANNELS.prompts.delete, ["id"], async ({ id }: { id?: unknown }) => {
    if (typeof id !== "string" || !personaPromptStore) {
      return { ok: false, error: "invalid-persona-prompt-id" } as const;
    }
    try {
      const deleted = await personaPromptStore.delete(id);
      if (deleted) announceStateChange(deps, { change: "prompts" });
      return { ok: true, deleted } as const;
    } catch (err) {
      return { ok: false, error: (err as Error).message } as const;
    }
  });

}

export { PROMPTS_UPDATED };
