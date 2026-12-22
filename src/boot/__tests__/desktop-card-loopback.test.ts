import { describe, expect, it, vi } from "vitest";
import { desktopCardPresenters } from "../desktop-loopback.js";
import { createLoopbackCalls } from "../../core-protocol/loopback-method.js";

describe("desktop card loopback", () => {
  it.each(["main", "core"] as const)("retires delivered cards on %s disconnect", async side => {
    const calls = createLoopbackCalls();
    const native = {
      presentQuestionCard: vi.fn(),
      presentApprovalCard: vi.fn(),
      retireQuestion: vi.fn(),
      retireApproval: vi.fn(),
      waitForRecovery: async () => false,
    };
    const target = { surfaceId: "1", generation: 1 };
    const presenters = desktopCardPresenters(native, calls);
    const card = {
      id: "question", sessionId: "session", createdAt: Date.now(),
      questions: [{ question: "Proceed?", choices: ["Yes"], recommendedIndex: undefined }],
    };
    await presenters.presentQuestionCard(target, card);
    expect(native.presentQuestionCard).toHaveBeenCalledWith(target, {
      ...card, questions: [{ question: "Proceed?", choices: ["Yes"] }],
    });
    calls.close(side);
    expect(native.retireQuestion).toHaveBeenCalledExactlyOnceWith(target, card.id);
  });
});
