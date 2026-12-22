import { describe, expect, it, vi } from "vitest";
import { desktopCardPresenters } from "../desktop-loopback.js";
import { createLoopbackCalls } from "../../core-protocol/loopback-method.js";

describe("desktop card loopback", () => {
  it("encodes approval presentation, window recovery and retirement for a particular generation", async () => {
    const target = { surfaceId: "2", generation: 3 };
    const native = {
      presentQuestionCard: vi.fn(),
      presentApprovalCard: vi.fn(),
      retireQuestion: vi.fn(),
      retireApproval: vi.fn(),
      waitForRecovery: vi.fn(async () => true),
    };
    const presenters = desktopCardPresenters(native, createLoopbackCalls());
    const card = {
      id: "request", category: "tool" as const, toolName: "write_file", createdAt: 1789500000000,
      reason: "Write the requested report", args: { path: "report.md", text: "Summary" },
      requireExplicit: true, nonce: "nonce", hmac: "fixture",
    };
    await presenters.presentApprovalCard(target, card);
    expect(native.presentApprovalCard).toHaveBeenCalledWith(target, card);
    await expect(presenters.waitForRecovery(target)).resolves.toBe(true);
    expect(native.waitForRecovery).toHaveBeenCalledWith(target, expect.any(AbortSignal));
    presenters.retireApproval(target, card.id);
    await vi.waitFor(() => expect(native.retireApproval).toHaveBeenCalledWith(target, card.id, undefined));
  });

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
