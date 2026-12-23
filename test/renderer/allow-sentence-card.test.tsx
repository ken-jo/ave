// Drive approval sentences through the real composer and selector bridge before confirming a decision.
import "./setup.js";
import { describe, it, expect, vi, afterEach } from "vitest";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { renderApp } from "./render-app.js";
import { submitChatMessage } from "./helpers.js";
import { MOCK_DEFAULT_SESSION_ID } from "./mock-ave-api.js";
import { TEST_IDS, testIdSelector } from "../../src/shared/test-ids.js";
import { formatIpcError } from "../../src/ui/renderer/format-ipc-error.js";

const TARGET = "/home/example/reports/q3.md";
const PARENT = "/home/example/reports";

const LANE_CARD = '[data-testid="approval-lane-card"]';

// A request that names no conversation (a host or plugin ask) is drawn in the focused pane's lane, beside a usable composer.
function approvalRequest(overrides: Record<string, unknown> = {}) {
  return {
    id: "req-allow-1",
    category: "tool",
    kind: "out-of-allowed-dir",
    toolName: "read_file",
    args: {},
    reason: "outside allowed directories",
    createdAt: 0,
    requireExplicit: false,
    outOfAllowedDir: {
      candidatePath: TARGET,
      suggestedParent: PARENT,
      currentAllowed: ["/home/example/work"],
      adjacencyWarnings: [],
    },
    ...overrides,
  };
}

function requireValue<T>(value: T | null | undefined, description: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Missing ${description}`);
  }
  return value;
}

function mainComposer(container: HTMLElement) {
  return requireValue(
    container.querySelector<HTMLTextAreaElement>(testIdSelector(TEST_IDS.composerTextarea)),
    "main composer textarea",
  );
}

async function appWithPendingApproval(overrides: Record<string, unknown> = {}) {
  const app = await renderApp({ hasApiKey: true });
  const composer = mainComposer(app.container);
  await waitFor(() => expect(composer).toBeEnabled());
  act(() => composer.focus());
  await act(async () => {
    app.emitApproval(approvalRequest(overrides));
  });
  await waitFor(() =>
    expect(app.container.querySelector(LANE_CARD)).toBeTruthy(),
  );
  expect(composer).toHaveFocus();
  expect(composer.closest("[inert]")).toBeNull();
  return app;
}

const CHOICE_TESTID: Record<string, string> = {
  "deny-once": "deny-button",
  "allow-always": "allow-session-button",
  "allow-once": "approve-button",
};

const choice = (container: HTMLElement, name: string) =>
  container.querySelector(`[data-testid="${CHOICE_TESTID[name]}"]`) as HTMLButtonElement | null;

const systemText = (container: HTMLElement) => container.textContent ?? "";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("/allow — the sentence fills the form", () => {
  it("pre-selects the scope the host chose, and grants nothing until the button is pressed", async () => {
    const app = await appWithPendingApproval();
    const ns = window.ave as unknown as {
      approval: { selectSentence: ReturnType<typeof vi.fn>; respond: ReturnType<typeof vi.fn> };
    };
    ns.approval.selectSentence.mockResolvedValueOnce({
      ok: true,
      requestId: "req-allow-1",
      choice: "allow-always",
    });

    await submitChatMessage(app.container, "/allow 이 폴더는 앞으로 계속 열어도 돼");

    await waitFor(() => expect(ns.approval.selectSentence).toHaveBeenCalledTimes(1));
    expect(ns.approval.selectSentence.mock.calls[0][0]).toBe("req-allow-1");
    expect(ns.approval.selectSentence.mock.calls[0][1]).toContain("/allow");

    // Proposed focus and the visible grant target must move together before confirmation.
    await waitFor(() =>
      expect(choice(app.container, "allow-always")?.dataset.proposed).toBe("true"),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(choice(app.container, "allow-always")),
    );
    expect(
      app.container.querySelector('[data-testid="approval-decision-target"]')?.textContent,
    ).toContain(PARENT);

    expect(ns.approval.respond).not.toHaveBeenCalled();
    expect(app.container.querySelector(LANE_CARD)).toBeTruthy();

    await act(async () => {
      choice(app.container, "allow-always")!.click();
    });
    await waitFor(() => expect(ns.approval.respond).toHaveBeenCalledTimes(1));
    expect(ns.approval.respond.mock.calls[0][0]).toMatchObject({
      requestId: "req-allow-1",
      choice: "allow-always",
      rememberPattern: PARENT,
    });
  });

  it("never sends the sentence to the model as a chat message", async () => {
    const app = await appWithPendingApproval();
    const ns = window.ave as unknown as {
      approval: { selectSentence: ReturnType<typeof vi.fn> };
    };
    ns.approval.selectSentence.mockResolvedValueOnce({
      ok: true,
      requestId: "req-allow-1",
      choice: "allow-once",
    });

    await submitChatMessage(app.container, "/allow 한 번만 허용");

    await waitFor(() => expect(ns.approval.selectSentence).toHaveBeenCalledTimes(1));
    // Approval sentences are control gestures and must never enter the conversation or deferred turn queue.
    expect(app.api.chatSend).not.toHaveBeenCalled();
  });

  it("holds an ordinary draft of the conversation whose own card is open", async () => {
    const app = await renderApp({ hasApiKey: true });
    await act(async () => {
      app.emitApproval(approvalRequest({ sessionId: MOCK_DEFAULT_SESSION_ID }));
    });
    const composer = mainComposer(app.container);
    await waitFor(() => expect(composer.closest("[inert]")).not.toBeNull());

    for (const draft of ["keep this draft", "/allowance this folder"]) {
      fireEvent.change(composer, { target: { value: draft } });
      fireEvent.keyDown(composer, { key: "Enter" });
      expect(composer).toHaveValue(draft);
      expect(app.container.querySelector('[data-testid="composer-send-button"]')).toBeDisabled();
    }
    expect(app.api.chatSend).not.toHaveBeenCalled();
  });

  it("ignores a proposal for a scope this request does not offer", async () => {
    // Remote requests allow only one-shot or denial; reject wider proposals instead of approximating them.
    const app = await appWithPendingApproval({ allowedChoices: ["allow-once", "deny-once"] });
    const ns = window.ave as unknown as {
      approval: { selectSentence: ReturnType<typeof vi.fn>; respond: ReturnType<typeof vi.fn> };
    };
    ns.approval.selectSentence.mockResolvedValueOnce({
      ok: true,
      requestId: "req-allow-1",
      choice: "allow-always",
    });

    await submitChatMessage(app.container, "/allow 앞으로 계속 허용");

    await waitFor(() => expect(ns.approval.selectSentence).toHaveBeenCalledTimes(1));
    expect(choice(app.container, "allow-always")).toBeDisabled();
    expect(choice(app.container, "allow-always")).not.toHaveAttribute("data-proposed");
    expect(choice(app.container, "deny-once")?.tabIndex).toBe(0);
    expect(choice(app.container, "allow-once")?.tabIndex).toBe(-1);
    expect(mainComposer(app.container)).toHaveFocus();
    expect(ns.approval.respond).not.toHaveBeenCalled();
  });
});

describe("/allow — every failure is plain, and none of it is a grant", () => {
  it("does not invoke the filesystem scope selector for a generic tool approval", async () => {
    const app = await appWithPendingApproval({
      id: "req-generic-tool",
      kind: "tool",
      toolName: "bash",
      outOfAllowedDir: undefined,
    });
    const ns = window.ave as unknown as {
      approval: { selectSentence: ReturnType<typeof vi.fn>; respond: ReturnType<typeof vi.fn> };
    };
    await submitChatMessage(app.container, "/allow this folder");

    await waitFor(() => expect(systemText(app.container)).toContain(formatIpcError("allow-no-pending-request", undefined)));
    expect(mainComposer(app.container)).toHaveValue("");
    expect(ns.approval.selectSentence).not.toHaveBeenCalled();
    expect(ns.approval.respond).not.toHaveBeenCalled();
    expect(app.api.chatSend).not.toHaveBeenCalled();
    expect(app.container.querySelector("[data-proposed]")).toBeNull();
    expect(app.container.querySelector(LANE_CARD)).toBeTruthy();
  });

  it.each([
    ["no clear match", "allow-no-match"],
    ["no provider configured", "allow-selector-unavailable"],
    ["selection failed", "allow-selection-failed"],
    ["stale request id", "allow-no-pending-request"],
  ])("surfaces %s as ordinary text and decides nothing", async (_label, code) => {
    const app = await appWithPendingApproval();
    const ns = window.ave as unknown as {
      approval: { selectSentence: ReturnType<typeof vi.fn>; respond: ReturnType<typeof vi.fn> };
    };
    ns.approval.selectSentence.mockResolvedValueOnce({ ok: false, error: code });

    await submitChatMessage(app.container, "/allow 허용해줘");

    await waitFor(() => expect(ns.approval.selectSentence).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(systemText(app.container)).toContain(formatIpcError(code, undefined)));
    expect(ns.approval.respond).not.toHaveBeenCalled();
    expect(app.api.chatSend).not.toHaveBeenCalled();
    expect(app.container.querySelector("[data-proposed]")).toBeNull();
    expect(choice(app.container, "deny-once")?.tabIndex).toBe(0);
    expect(choice(app.container, "allow-once")?.tabIndex).toBe(-1);
    expect(mainComposer(app.container)).toHaveFocus();
    expect(systemText(app.container)).not.toContain(code);
  });

  it("says so plainly when nothing is waiting, and does not talk to the model", async () => {
    const app = await renderApp({ hasApiKey: true });
    const ns = window.ave as unknown as {
      approval: { selectSentence: ReturnType<typeof vi.fn>; respond: ReturnType<typeof vi.fn> };
    };

    await submitChatMessage(app.container, "/allow 그 폴더 허용해줘");

    // Without a pending request id, answer locally without calling the host selector.
    await waitFor(() => expect(systemText(app.container)).toContain("/allow"));
    expect(ns.approval.selectSentence).not.toHaveBeenCalled();
    expect(ns.approval.respond).not.toHaveBeenCalled();
    expect(app.api.chatSend).not.toHaveBeenCalled();
  });

  it("drops a proposal that arrives after its request is gone", async () => {
    const app = await appWithPendingApproval();
    const ns = window.ave as unknown as {
      approval: { selectSentence: ReturnType<typeof vi.fn>; respond: ReturnType<typeof vi.fn> };
    };
    let release!: (v: unknown) => void;
    ns.approval.selectSentence.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    await submitChatMessage(app.container, "/allow 계속 허용");
    await waitFor(() => expect(ns.approval.selectSentence).toHaveBeenCalledTimes(1));

    await act(async () => {
      choice(app.container, "deny-once")!.click();
    });
    await waitFor(() => expect(ns.approval.respond).toHaveBeenCalledTimes(1));

    await act(async () => {
      release({ ok: true, requestId: "req-allow-1", choice: "allow-always" });
      await Promise.resolve();
    });
    expect(app.container.querySelector("[data-proposed]")).toBeNull();
    expect(ns.approval.respond).toHaveBeenCalledTimes(1);
  });

  it("never carries a proposal from one FIFO head onto the next request", async () => {
    const app = await appWithPendingApproval();
    const ns = window.ave as unknown as {
      approval: { selectSentence: ReturnType<typeof vi.fn>; respond: ReturnType<typeof vi.fn> };
    };
    ns.approval.selectSentence.mockResolvedValueOnce({
      ok: true,
      requestId: "req-allow-1",
      choice: "allow-always",
    });

    await act(async () => {
      app.emitApproval(approvalRequest({
        id: "req-allow-2",
        outOfAllowedDir: {
          candidatePath: "/home/example/reports/q4.md",
          suggestedParent: "/home/example/reports",
          currentAllowed: ["/home/example/work"],
          adjacencyWarnings: [],
        },
      }));
    });

    await submitChatMessage(app.container, "/allow continue for this folder");
    await waitFor(() =>
      expect(choice(app.container, "allow-always")?.dataset.proposed).toBe("true"),
    );
    await waitFor(() => expect(choice(app.container, "allow-always")).toHaveFocus());
    await userEvent.click(requireValue(choice(app.container, "deny-once"), "deny-once button"));
    await waitFor(() =>
      expect(
        app.container.querySelector(LANE_CARD)
          ?.getAttribute("data-approval-request-id"),
      ).toBe("req-allow-2"),
    );

    expect(app.container.querySelector("[data-proposed]")).toBeNull();
    expect(choice(app.container, "deny-once")?.tabIndex).toBe(0);
    expect(choice(app.container, "allow-once")?.tabIndex).toBe(-1);
    expect(choice(app.container, "allow-always")?.tabIndex).toBe(-1);
    expect(
      app.container.querySelector(testIdSelector(TEST_IDS.approvalReviewDetails))?.textContent,
    ).toContain("/home/example/reports/q4.md");
    expect(ns.approval.respond).toHaveBeenCalledTimes(1);
  });
});
