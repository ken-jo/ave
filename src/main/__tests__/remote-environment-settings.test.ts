import { expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../../data/settings-defaults.js";
import { settingsForRemoteScreen } from "../remote-environment-settings.js";

it("gives an opened screen its look and its models, and nothing that was put anywhere else", () => {
  const mark = "only-on-this-computer";
  const marked = (value: unknown): unknown => Array.isArray(value) ? [...value, mark]
    : value && typeof value === "object" ? { ...Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, marked(entry)])), addedLater: mark }
    : typeof value === "string" ? mark : value;
  const settings = {
    ...marked(structuredClone(DEFAULT_SETTINGS)) as typeof DEFAULT_SETTINGS,
    addedLater: mark,
    appearance: { ...DEFAULT_SETTINGS.appearance, language: "ko" as const },
    workBoard: DEFAULT_SETTINGS.workBoard,
    activeChatModel: { kind: "api" as const, vendor: "openai" as const, model: "chosen-model" },
    permissions: { unansweredCardCloseMinutes: 5 as const },
    llm: {
      ...marked(DEFAULT_SETTINGS.llm) as typeof DEFAULT_SETTINGS.llm,
      activeChatRuntime: DEFAULT_SETTINGS.llm.activeChatRuntime, provider: "openai" as const, streamSmoothing: "none" as const, pinnedModels: ["chosen-model"],
      marketplaceProviderPresetId: "preset",
      vendors: { openai: { model: "chosen-model", enableThinking: true, thinkingBudgetTokens: 5, baseUrl: mark, vertexProject: mark, addedLater: mark } },
    },
    chat: { ...DEFAULT_SETTINGS.chat, systemPrompt: mark, autoCompact: false },
  };
  const layout = { version: 3 } as never;
  const seen = settingsForRemoteScreen(settings as never, layout);
  expect(JSON.stringify(seen)).not.toContain(mark);
  expect(seen).toMatchObject({
    appearance: { language: "ko" }, chat: { autoCompact: false }, activeChatModel: { model: "chosen-model" },
    llm: { provider: "openai", vendors: { openai: { model: "chosen-model" } } }, system: { mainLayout: layout },
  });
});
