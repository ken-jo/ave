import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { testSurface } from "../../__tests__/support/approval-surface.js";
import { remoteConnectionFixture } from "../../__tests__/support/remote-connection.js";
import { makeMockWebContents, settledProbe } from "../../__tests__/test-helpers.js";
import { ApprovalGate } from "../../permissions/approval-gate.js";
import type { RequestedOutputPage } from "../../permissions/requested-output-approval.js";
import type { TailnetControllerAuthority } from "../../shared/chat-origin.js";
import { turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import { AskUserQuestionGate } from "../ask-user-question-gate.js";

const CHAT = "chat-on-the-page";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** The two gates of one host, with a window or as `--serve`, and a phone that is paired on paper only. */
function host(window: boolean) {
  const wc = makeMockWebContents();
  const surface = testSurface(wc);
  const approvals = new ApprovalGate(null, undefined, 0, undefined, { onDenied: vi.fn() });
  const questions = new AskUserQuestionGate(() => window ? surface : null, undefined, undefined, approvals);
  onTestFinished(() => { questions.disposeAll(); approvals.disposeAll(); });
  const phone = remoteConnectionFixture({ phone: true });
  const isCurrent = () => phone.pairing.current;
  const page: RequestedOutputPage = {
    id: "phone-page", login: "owner@example.com", authority: { isCurrent, refreshCurrent: async () => isCurrent() }, canViewProject: () => false,
    conversation: { sessionId: CHAT, controller: phone.authority as TailnetControllerAuthority },
  };
  const ask = () => questions.ask({ sessionId: CHAT, questions: [
    { question: "Which one?", choices: ["First", "Second"], recommendedIndex: 1 },
    { question: "Which of these?", choices: ["A", "B", "C"], allowMultiple: true, allowFreeText: true },
  ] });
  return { surface, questions, pairing: phone.pairing, page, connect: () => void approvals.listRequestedOutputCards(page), ask };
}
const ANSWERS = [{ choice: "Second" }, { choices: ["A", "C"], freeText: "and one more" }];

describe("questions of the conversation a paired page shows", () => {
  it.each([true, false])("takes the page's answer (a window exists: %s)", async (window) => {
    const { questions, page, connect, ask } = host(window);
    connect();
    const answered = ask();
    const [card] = questions.listForPage(page);
    expect(card.questions).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    await expect(questions.resolveFromPage({ requestId: card.id, answers: ANSWERS }, page)).resolves.toBe(true);
    await expect(answered).resolves.toEqual({ requestId: card.id, answers: ANSWERS });
    expect(questions.listForPage(page)).toEqual([]);
  });

  it.each(["window", "page"] as const)("counts one answer when both answer at the same moment, the %s first", async (first) => {
    const { surface, questions, page, connect, ask } = host(true);
    connect();
    const answered = ask();
    const [{ id }] = questions.listForPage(page);
    const atWindow = () => questions.resolve({ requestId: id, dismissed: true }, surface);
    if (first === "window") {
      const late = questions.resolveFromPage({ requestId: id, answers: ANSWERS }, page);
      expect(atWindow()).toBe(true);
      await expect(late).resolves.toBe(false);
      await expect(answered).resolves.toMatchObject({ dismissed: true });
    } else {
      await expect(questions.resolveFromPage({ requestId: id, answers: ANSWERS }, page)).resolves.toBe(true);
      expect(atWindow()).toBe(false);
      await expect(answered).resolves.toMatchObject({ answers: ANSWERS });
    }
  });

  it("refuses an answer after withdrawal, a label nobody offered, and a page of another conversation", async () => {
    const { questions, page, pairing, connect, ask } = host(true);
    connect();
    void ask();
    const [{ id }] = questions.listForPage(page);
    const elsewhere = { ...page, conversation: { sessionId: "another", controller: remoteConnectionFixture({ phone: true }).authority as TailnetControllerAuthority } };
    expect(questions.listForPage(elsewhere)).toEqual([]);
    await expect(questions.resolveFromPage({ requestId: id, answers: ANSWERS }, elsewhere)).resolves.toBe(false);
    await expect(questions.resolveFromPage({ requestId: id, answers: [{ choice: "Third" }, ANSWERS[1]] }, page)).resolves.toBe(false);
    const { conversation: _none, ...sendsOnly } = page;
    expect(questions.listForPage(sendsOnly)).toEqual([]);
    pairing.current = false;
    await expect(questions.resolveFromPage({ requestId: id, answers: ANSWERS }, page)).resolves.toBe(false);
    expect(questions.pendingCount).toBe(1);
  });

  it("asks nobody on a host without a window while no page is there", async () => {
    await expect(host(false).ask()).resolves.toMatchObject({ dismissed: true });
  });

  it.each([
    ["a turn the paired person did not send", { approvalSurface: "unavailable" }],
    ["a schedule", { headless: true }],
  ] as const)("asks nobody in %s, also while a page shows the conversation", async (_what, turn) => {
    const { questions, connect, ask } = host(false);
    connect();
    await expect(turnExtensionPolicyContext.run({ allowExternalHooks: true, ...turn }, ask)).resolves.toMatchObject({ dismissed: true });
    expect(questions.pendingCount).toBe(0);
  });

  it("is passed over once the turn has nobody left to ask, though another page still shows the conversation", async () => {
    const { questions, connect, ask } = host(false);
    connect();
    let approvalSurface: "interactive" | "unavailable" = "interactive";
    const answered = turnExtensionPolicyContext.run({ allowExternalHooks: true, get approvalSurface() { return approvalSurface; } }, ask);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(questions.pendingCount).toBe(1);
    approvalSurface = "unavailable";
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(answered).resolves.toMatchObject({ dismissed: true });
  });

  it("is passed over on a host without a window once the page's authority ends", async () => {
    const { questions, pairing, connect, ask } = host(false);
    connect();
    const answered = ask();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(questions.pendingCount).toBe(1);
    pairing.current = false;
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(answered).resolves.toMatchObject({ dismissed: true });
  });

  it("stays with the window when the page's authority ends", async () => {
    const { questions, pairing, connect, ask } = host(true);
    connect();
    const probe = settledProbe(ask());
    pairing.current = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(questions.pendingCount).toBe(1);
    void probe;
  });
});
