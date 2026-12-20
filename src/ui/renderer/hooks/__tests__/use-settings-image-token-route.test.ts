// The composer's draft meter counts images the way the main-process projection does for the same runtime.
import { renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useSettings } from "../use-settings.js";
import type { AveApi } from "../../types.js";
import { makeMockAveApi } from "../../../../../test/renderer/mock-ave-api.js";
import { fakeAppSettings } from "../../../../../test/renderer/fake-app-settings.js";
import {
  estimateOutgoingUserMessageTokens,
  serializeUserContentForEstimation,
} from "../../../../shared/multimodal-token-estimate.js";
import { estimateTokens } from "../../../../shared/token-estimate.js";
import {
  createSubscriptionLlmProvider,
  serializeSubscriptionConversationPayload,
} from "../../../../main/subscription-llm-provider.js";
import type { SubscriptionRuntimeService } from "../../../../main/subscription-runtime-service.js";
import type { GenericMessage } from "../../../../engine/llm/types.js";

const IMAGE = { type: "image" as const, image: "data:image/png;base64,iVBORw0KGgo=", mimeType: "image/png", width: 1920, height: 1080 };

/** What the main process projects for this runtime's images: the projection less the serialized text envelope. */
function backendImageTokens(selection: { provider: "claude-code" | "codex"; model: string }): number {
  const provider = createSubscriptionLlmProvider({
    selection: { kind: "subscription", ...selection },
    service: { openTextSession: vi.fn() } as Pick<SubscriptionRuntimeService, "openTextSession">,
  });
  const messages: GenericMessage[] = [{ role: "user", content: [{ type: "text", text: "Look." }, IMAGE] }];
  const projection = provider.projectRequestInput({
    systemPrompt: "", toolSchemas: [], messages, imageTokenRoute: { kind: "openai" },
  });
  const payload = serializeSubscriptionConversationPayload({ model: selection.model, systemPrompt: "", messages });
  return (projection?.messageTokens ?? Number.NaN) - estimateTokens(payload.text);
}

async function draftImageTokens(activeChatRuntime: { provider: "claude-code" | "codex"; model: string }): Promise<number> {
  // The API slot is OpenAI, so a meter that ignored the subscription runtime would count OpenAI tiles.
  const settings = fakeAppSettings({
    llm: {
      provider: "openai",
      vendors: { openai: { model: "gpt-5.4-mini" } },
      activeChatRuntime: { kind: "subscription", ...activeChatRuntime },
    },
  });
  const { api } = makeMockAveApi({ settings });
  const { result } = renderHook(() => useSettings(api as unknown as AveApi));
  await waitFor(() => expect(result.current.activeSubscriptionRuntime).not.toBeNull());
  // The meter's figure for this draft, less its serialized text: what it adds for the image.
  const meter = estimateOutgoingUserMessageTokens("Look.", [IMAGE], result.current.llmImageTokenRoute);
  return meter - estimateTokens(serializeUserContentForEstimation([{ type: "text", text: "Look." }, IMAGE]));
}

describe("draft meter image tokens on a subscription runtime", () => {
  it("counts Claude Code images on its model's Claude tier, as the main-process projection does", async () => {
    const selection = { provider: "claude-code" as const, model: "claude-opus-5-5" };
    const draft = await draftImageTokens(selection);
    expect(draft).toBe(backendImageTokens(selection));
    // 1920x1080 on the high-resolution tier: 69 x 39 patches, not the 2,125 of twelve OpenAI tiles.
    expect(draft).toBe(2_691);
  });

  it("keeps the tile formula on the Codex runtime on both sides", async () => {
    const selection = { provider: "codex" as const, model: "gpt-5.5-codex" };
    const draft = await draftImageTokens(selection);
    expect(draft).toBe(backendImageTokens(selection));
    expect(draft).toBe(85 + 12 * 170);
  });
});
