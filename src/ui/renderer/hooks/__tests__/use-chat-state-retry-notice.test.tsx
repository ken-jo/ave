import "../../../../../test/renderer/setup.js";
import { describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { t } from "../../../../i18n/index.js";
import { RETRY_STEERING_NOT_RESENT } from "../../../../shared/chat-origin.js";
import type { AveApi } from "../../types.js";
import { useChatState } from "../use-chat-state.js";

function renderWithRetryReply(reply: { ok: boolean; notice?: string }) {
  const api = {
    onChatStream: () => () => {},
    onChatFallback: () => () => {},
    onLogEntry: () => () => {},
    onPluginInstallProgress: () => () => {},
    onPluginInstallResult: () => () => {},
    onPluginUninstallResult: () => () => {},
    captureUserKeyboardIntent: () => undefined,
    chatRetryEffort: vi.fn(async () => reply),
  } as unknown as AveApi;
  return renderHook(() => useChatState(api, () => {}));
}

describe("retry notice", () => {
  it("tells the user that queued messages from the retried turn were not re-sent", async () => {
    const hook = renderWithRetryReply({ ok: true, notice: RETRY_STEERING_NOT_RESENT });
    await act(async () => {
      await hook.result.current.handleRetryEffort();
    });
    expect(hook.result.current.entries).toContainEqual({ kind: "system", text: t("useChatState.retrySteeringNotResent") });
  });

  it("adds no notice to a plain retry", async () => {
    const hook = renderWithRetryReply({ ok: true });
    await act(async () => {
      await hook.result.current.handleRetryEffort();
    });
    expect(hook.result.current.entries.some((entry) => entry.kind === "system")).toBe(false);
  });
});
