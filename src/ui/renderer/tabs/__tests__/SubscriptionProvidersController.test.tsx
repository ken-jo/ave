import "../../../../../test/renderer/setup.js";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getLocale, setLocale } from "../../../../i18n/runtime.js";
import { loadLocaleMessages } from "../../../../i18n/messages/index.js";
import type {
  SubscriptionRuntimeActionResult,
  SubscriptionRuntimeId,
  SubscriptionRuntimeStatus,
  SubscriptionRuntimeStatusUpdatedEvent,
} from "../../../../shared/subscription-runtime.js";
import type { AppSettings, AveApi } from "../../types.js";
import { useSubscriptionProviders } from "../SubscriptionProvidersController.js";
import { SUBSCRIPTION_RUNTIME_DESCRIPTORS } from "../../../../shared/subscription-runtime.js";
import { SubscriptionAuthControls } from "../SubscriptionProvidersSection.js";

/** Render the subscription state hook with its section to verify the composed model-chooser boundary. */
function SubscriptionProvidersController({ api }: { api: AveApi }) {
  const { props } = useSubscriptionProviders(api);
  return (
    <div>
      {/* The settings page returns chat to the API path by CHOOSING an API
          model in the unified chooser; there is no separate button any more.
          The harness calls the same action directly so these tests keep
          exercising the controller rather than a particular control. */}
      <button
        type="button"
        data-testid="subscription-providers:use-api-for-chat"
        disabled={props.apiChatActive || props.apiChatBusy || props.chatSelectionBusy}
        onClick={() => void props.actions.useApiForChat?.()}
      >
        use api
      </button>
      {props.apiChatError ? (
        <p data-testid="subscription-providers:api-chat-error">{props.apiChatError}</p>
      ) : null}
      {props.providers.map((provider) => (
        <div key={provider.descriptor.id}>
          <SubscriptionAuthControls provider={provider} actions={props.actions} />
          {/* The connection word is the settings row's to draw; what the tests
              need from the controller is the projection behind it. */}
          <span data-testid={`subscription-state:${provider.descriptor.id}`}>
            {provider.status?.connection ?? "unknown"}
          </span>
          {/* The provider card carries no model list and no "use for chat"
              button any more: both live in the settings page's one chooser.
              These stand in for that chooser so the tests keep exercising the
              controller rather than a particular control. */}
          <button
            type="button"
            data-testid={`subscription-chooser:${provider.descriptor.id}:provider-default`}
            disabled={props.chatSelectionBusy}
            onClick={() => void props.actions.useForChat?.(provider.descriptor.id, null)}
          >
            use provider default
          </button>
          {(provider.status?.models ?? []).map((model) => (
            <button
              key={model.id}
              type="button"
              data-testid={`subscription-chooser:${provider.descriptor.id}:${model.id}`}
              disabled={props.chatSelectionBusy}
              onClick={() => void props.actions.useForChat?.(provider.descriptor.id, model.id)}
            >
              {model.label}
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}

function connectedStatus(provider: SubscriptionRuntimeId): SubscriptionRuntimeStatus {
  return {
    provider,
    runtime: "ready",
    connection: "connected",
    planType: "subscription",
    pendingLogin: null,
    pendingDeviceCode: null,
    canOpenVerificationUrl: false,
    version: "test",
    capabilities: {
      chat: true,
      images: true,
      imageAttachmentLimits: {
        maxCount: 5,
        maxBytesPerImage: 25 * 1024 * 1024,
        maxTotalBytes: 25 * 1024 * 1024,
      },
      files: true,
      tools: true,
      projectAccess: true,
      plugins: true,
      mcp: true,
      generateText: true,
      compaction: true,
      routine: true,
      subagent: true,
    },
  };
}

function signedOutStatus(provider: SubscriptionRuntimeId): SubscriptionRuntimeStatus {
  const status = connectedStatus(provider);
  return {
    ...status,
    connection: "signed-out",
    capabilities: {
      ...status.capabilities,
      chat: false,
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function controllerApi() {
  const subscriptionRuntimeStatus = vi.fn(async (provider: SubscriptionRuntimeId) => ({
    ok: true as const,
    status: connectedStatus(provider),
  }));
  const subscriptionListModels = vi.fn(async (provider: SubscriptionRuntimeId) => ({
    ok: true as const,
    status: connectedStatus(provider),
    models: provider === "codex"
      ? [{ id: "gpt-5.6-codex", displayName: "GPT-5.6 Codex", isDefault: true }]
      : [],
  }));
  const subscriptionUseForChat = vi.fn(async (
    provider: SubscriptionRuntimeId,
    _model: string | undefined,
  ) => ({ ok: true as const, status: connectedStatus(provider) }));
  const api = {
    getSettings: vi.fn(async () => ({ llm: { activeChatRuntime: { kind: "api" } } })),
    onSettingsUpdated: vi.fn(() => () => {}),
    subscriptionRuntimeStatus,
    onSubscriptionRuntimeStatusUpdated: vi.fn(() => () => {}),
    subscriptionListModels,
    subscriptionUseForChat,
  } as unknown as AveApi;
  return { api, subscriptionRuntimeStatus, subscriptionListModels, subscriptionUseForChat };
}

let localeBeforeTest = getLocale();

beforeEach(() => {
  localeBeforeTest = getLocale();
  setLocale("en");
});

afterEach(() => {
  setLocale(localeBeforeTest);
});

describe("SubscriptionProvidersController", () => {
  it("removes the previous catalogue on disconnect and waits for a fresh catalogue on reconnect", async () => {
    const { api, subscriptionRuntimeStatus, subscriptionListModels } = controllerApi();
    let update: ((event: SubscriptionRuntimeStatusUpdatedEvent) => void) | undefined;
    api.onSubscriptionRuntimeStatusUpdated = (listener) => { update = listener; return () => {}; };
    render(<SubscriptionProvidersController api={api} />);
    const row = "subscription-chooser:codex:gpt-5.6-codex";
    await screen.findByTestId(row);
    if (!update) throw new Error("Missing subscription status listener");

    subscriptionRuntimeStatus.mockResolvedValueOnce({ ok: true, status: signedOutStatus("codex") });
    act(() => update?.({ provider: "codex", revision: 1 }));
    await waitFor(() => expect(screen.getByTestId("subscription-state:codex")).toHaveTextContent("signed-out"));
    expect(screen.queryByTestId(row)).toBeNull();

    const fresh = deferred<Awaited<ReturnType<typeof subscriptionListModels>>>();
    subscriptionListModels.mockReturnValueOnce(fresh.promise);
    act(() => update?.({ provider: "codex", revision: 2 }));
    await waitFor(() => expect(screen.getByTestId("subscription-state:codex")).toHaveTextContent("connected"));
    expect(screen.queryByTestId(row)).toBeNull();
    await act(async () => fresh.resolve({
      ok: true, status: connectedStatus("codex"), models: [{ id: "example-fresh", displayName: "Fresh", isDefault: false }],
    }));
    expect(await screen.findByTestId("subscription-chooser:codex:example-fresh")).toBeVisible();
  });

  it("projects quota reports through status invalidations and clears them on sign-out", async () => {
    const { api } = controllerApi();
    let connected = true;
    let usedPercent = 32;
    let emitStatusUpdated: ((event: SubscriptionRuntimeStatusUpdatedEvent) => void) | undefined;
    const quotaStatus = (provider: SubscriptionRuntimeId): SubscriptionRuntimeStatus => ({
      ...(provider === "codex" && !connected ? signedOutStatus(provider) : connectedStatus(provider)),
      ...(provider === "codex" ? { planUsage: { observedAt: Date.now(), windows: [{ id: "codex:primary", usedPercent }] } } : {}),
    });
    api.subscriptionRuntimeStatus = vi.fn(async (provider: SubscriptionRuntimeId) => ({ ok: true as const, status: quotaStatus(provider) }));
    api.subscriptionListModels = vi.fn(async (provider: SubscriptionRuntimeId) => ({ ok: true as const, status: quotaStatus(provider), models: [] }));
    api.onSubscriptionRuntimeStatusUpdated = (handler) => {
      emitStatusUpdated = handler;
      return () => {};
    };
    render(<SubscriptionProvidersController api={api} />);
    expect(await screen.findByText("32% used")).toBeVisible();
    usedPercent = 46;
    act(() => emitStatusUpdated?.({ provider: "codex", revision: 1 }));
    expect(await screen.findByText("46% used")).toBeVisible();
    connected = false;
    act(() => emitStatusUpdated?.({ provider: "codex", revision: 2 }));
    await waitFor(() => expect(screen.queryByTestId("subscription-plan-usage")).toBeNull());
  });

  it.each(["en", "ko"] as const)("shows a verify failure on the card when the status refresh also fails in %s", async (locale) => {
    await loadLocaleMessages(locale);
    setLocale(locale);
    const { api } = controllerApi();
    let verified = false;
    api.subscriptionRuntimeStatus = vi.fn(async (provider: SubscriptionRuntimeId): Promise<SubscriptionRuntimeActionResult> => {
      if (verified && provider === "codex") {
        return { ok: false, error: "subscription-operation-failed" };
      }
      return { ok: true, status: {
        ...connectedStatus(provider),
        runtime: "unverified",
        connection: "unknown",
        capabilities: { ...connectedStatus(provider).capabilities, chat: false },
      } };
    });
    api.subscriptionVerifyRuntime = vi.fn(async (): Promise<SubscriptionRuntimeActionResult> => {
      verified = true;
      return { ok: false, error: "subscription-runtime-unavailable" };
    });
    render(<SubscriptionProvidersController api={api} />);
    fireEvent.click(await screen.findByTestId("subscription-provider:codex:verify-runtime"));

    const error = await screen.findByTestId("subscription-provider:codex:error");
    expect(error).toBeVisible();
    expect(error).toHaveAttribute("role", "alert");
    expect(error).toHaveTextContent(locale === "en"
      ? "The subscription runtime is unavailable."
      : "구독 런타임을 사용할 수 없습니다.");
    expect(api.subscriptionVerifyRuntime).toHaveBeenCalledWith("codex");
    expect(screen.getByTestId("subscription-provider:codex")).toContainElement(error);
    expect(screen.queryByTestId("subscription-provider:codex:login-browser")).toBeNull();
  });

  it("loads every common provider status and uses the generic selected chat runtime", async () => {
    const {
      api,
      subscriptionRuntimeStatus,
      subscriptionListModels,
      subscriptionUseForChat,
    } = controllerApi();
    render(<SubscriptionProvidersController api={api} />);

    await waitFor(() => {
      expect(subscriptionRuntimeStatus).toHaveBeenCalledWith("codex");
      expect(subscriptionRuntimeStatus).toHaveBeenCalledWith("kimi-code");
      expect(subscriptionRuntimeStatus).toHaveBeenCalledWith("grok-build");
      expect(subscriptionRuntimeStatus).toHaveBeenCalledWith("claude-code");
    });

    // Asked for on its own, as soon as the provider reports itself connected: the chooser cannot offer what nothing fetched,
    // and there is no longer a button on the card to fetch it with.
    fireEvent.click(await screen.findByTestId("subscription-chooser:codex:gpt-5.6-codex"));
    await waitFor(() => {
      expect(subscriptionListModels).toHaveBeenCalledWith("codex");
      expect(subscriptionUseForChat).toHaveBeenCalledWith("codex", "gpt-5.6-codex");
      expect(subscriptionRuntimeStatus.mock.calls.filter(([provider]) => provider === "codex")).toHaveLength(2);
    });
  });

  it("asks main for a live status only when the user checks again", async () => {
    const { api, subscriptionRuntimeStatus } = controllerApi();
    subscriptionRuntimeStatus.mockImplementation(async (provider: SubscriptionRuntimeId) => ({
      ok: true as const,
      status: { ...signedOutStatus(provider), runtime: "not-configured" as const },
    }));
    render(<SubscriptionProvidersController api={api} />);
    await waitFor(() => expect(subscriptionRuntimeStatus).toHaveBeenCalledWith("claude-code"));
    expect(subscriptionRuntimeStatus.mock.calls.every((call) => call.length === 1)).toBe(true);

    fireEvent.click(await screen.findByTestId("subscription-provider:claude-code:check-again"));
    await waitFor(() => expect(subscriptionRuntimeStatus).toHaveBeenLastCalledWith("claude-code", { refresh: true }));
  });

  it("keeps the newest status when an older read completes after a status invalidation", async () => {
    const staleCodexStatus = deferred<{
      ok: true;
      status: SubscriptionRuntimeStatus;
    }>();
    let codexStatusReads = 0;
    let emitStatusUpdated: ((event: SubscriptionRuntimeStatusUpdatedEvent) => void) | undefined;
    const subscriptionRuntimeStatus = vi.fn((provider: SubscriptionRuntimeId) => {
      if (provider !== "codex") {
        return Promise.resolve({ ok: true as const, status: connectedStatus(provider) });
      }
      codexStatusReads += 1;
      return codexStatusReads === 1
        ? staleCodexStatus.promise
        : Promise.resolve({ ok: true as const, status: connectedStatus(provider) });
    });
    const api = {
      getSettings: vi.fn(async () => ({ llm: { activeChatRuntime: { kind: "api" } } })),
      onSettingsUpdated: vi.fn(() => () => {}),
      onSubscriptionRuntimeStatusUpdated: vi.fn((handler: (event: SubscriptionRuntimeStatusUpdatedEvent) => void) => {
        emitStatusUpdated = handler;
        return () => {};
      }),
      subscriptionRuntimeStatus,
    } as unknown as AveApi;

    render(<SubscriptionProvidersController api={api} />);
    await waitFor(() => expect(subscriptionRuntimeStatus).toHaveBeenCalledWith("codex"));

    act(() => emitStatusUpdated?.({ provider: "codex", revision: 1 }));
    // One initial read per runtime, then the invalidated Codex re-read.
    await waitFor(() => expect(subscriptionRuntimeStatus).toHaveBeenCalledTimes(SUBSCRIPTION_RUNTIME_DESCRIPTORS.length + 1));
    await waitFor(() => {
      expect(screen.getByTestId("subscription-state:codex")).toHaveTextContent("connected");
    });

    await act(async () => {
      staleCodexStatus.resolve({ ok: true, status: signedOutStatus("codex") });
      await staleCodexStatus.promise;
    });
    expect(screen.getByTestId("subscription-state:codex")).toHaveTextContent("connected");
  });

  it("does not let a status event clear an in-flight login action", async () => {
    const pendingLogin = deferred<{
      ok: true;
      status: SubscriptionRuntimeStatus;
    }>();
    let emitStatusUpdated: ((event: SubscriptionRuntimeStatusUpdatedEvent) => void) | undefined;
    const subscriptionRuntimeStatus = vi.fn(async (provider: SubscriptionRuntimeId) => ({
      ok: true as const,
      status: signedOutStatus(provider),
    }));
    const subscriptionStartLogin = vi.fn(() => pendingLogin.promise);
    const api = {
      getSettings: vi.fn(async () => ({ llm: { activeChatRuntime: { kind: "api" } } })),
      onSettingsUpdated: vi.fn(() => () => {}),
      onSubscriptionRuntimeStatusUpdated: vi.fn((handler: (event: SubscriptionRuntimeStatusUpdatedEvent) => void) => {
        emitStatusUpdated = handler;
        return () => {};
      }),
      subscriptionRuntimeStatus,
      subscriptionStartLogin,
    } as unknown as AveApi;

    render(<SubscriptionProvidersController api={api} />);
    const login = await screen.findByTestId("subscription-provider:codex:login-browser");
    fireEvent.click(login);
    await waitFor(() => expect(subscriptionStartLogin).toHaveBeenCalledWith("codex", "browser"));

    act(() => emitStatusUpdated?.({ provider: "codex", revision: 1 }));
    await waitFor(() => {
      expect(subscriptionRuntimeStatus.mock.calls.filter(([provider]) => provider === "codex").length)
        .toBeGreaterThan(1);
    });
    expect(screen.getByTestId("subscription-provider:codex:login-browser")).toBeDisabled();

    await act(async () => {
      pendingLogin.resolve({ ok: true, status: { ...signedOutStatus("codex"), connection: "pending" } });
      await pendingLogin.promise;
    });
  });

  it.each([[true, null], [undefined, "subscription-operation-failed"]] as const)(
    "a chat selection that did not take, overtaken by a newer choice: %s", async (superseded, shown) => {
      const { api, subscriptionRuntimeStatus } = controllerApi();
      api.subscriptionUseForChat = vi.fn(async (provider: SubscriptionRuntimeId) => ({
        ok: false as const, error: "subscription-operation-failed" as const, status: connectedStatus(provider), ...(superseded ? { superseded } : {}),
      }));
      const { result } = renderHook(() => useSubscriptionProviders(api));
      await waitFor(() => expect(result.current.providers.find(({ descriptor }) => descriptor.id === "codex")?.status?.connection).toBe("connected"));
      subscriptionRuntimeStatus.mockClear();
      await act(async () => { await result.current.props.actions.useForChat?.("codex", "gpt-5.6-codex"); });
      expect(subscriptionRuntimeStatus).toHaveBeenCalledWith("codex");
      expect(result.current.providers.find(({ descriptor }) => descriptor.id === "codex")?.status?.errorCode ?? null).toBe(shown);
    },
  );

  it("serializes local chat selection and clears obsolete API failures after a runtime update", async () => {
    const pendingSelection = deferred<{
      ok: true;
      status: SubscriptionRuntimeStatus;
    }>();
    let emitSettings: ((settings: AppSettings) => void) | undefined;
    const subscriptionUseApiForChat = vi.fn(async () => ({
      ok: false as const,
      error: "subscription-operation-failed" as const,
    }));
    const subscriptionUseForChat = vi.fn(() => pendingSelection.promise);
    const api = {
      getSettings: vi.fn(async () => ({
        llm: { activeChatRuntime: { kind: "subscription" as const, provider: "codex" as const } },
      })),
      onSettingsUpdated: vi.fn((handler: (settings: AppSettings) => void) => {
        emitSettings = handler;
        return () => {};
      }),
      onSubscriptionRuntimeStatusUpdated: vi.fn(() => () => {}),
      subscriptionRuntimeStatus: vi.fn(async (provider: SubscriptionRuntimeId) => ({
        ok: true as const,
        status: connectedStatus(provider),
      })),
      subscriptionUseApiForChat,
      subscriptionUseForChat,
    } as unknown as AveApi;

    render(<SubscriptionProvidersController api={api} />);
    const useApiForChat = await screen.findByTestId("subscription-providers:use-api-for-chat");
    // Wait for the initial subscription setting to land. Clicking while the controller still has its default API projection
    // races the initial refresh, which legitimately clears the newly rendered API error.
    await waitFor(() => expect(useApiForChat).not.toBeDisabled());
    fireEvent.click(useApiForChat);
    await waitFor(() => {
      expect(screen.getByTestId("subscription-providers:api-chat-error")).toBeTruthy();
    });

    // A newer main-owned runtime selection makes a prior API error obsolete.
    act(() => {
      emitSettings?.({
        llm: { activeChatRuntime: { kind: "subscription", provider: "kimi-code" } },
      } as AppSettings);
    });
    expect(screen.queryByTestId("subscription-providers:api-chat-error")).toBeNull();

    const kimiUseForChat = await screen.findByTestId("subscription-chooser:kimi-code:provider-default");
    await waitFor(() => expect(kimiUseForChat).not.toBeDisabled());
    fireEvent.click(kimiUseForChat);
    await waitFor(() => {
      expect(subscriptionUseForChat).toHaveBeenCalledWith("kimi-code", undefined);
    });

    // One renderer must not issue a second, conflicting API/provider choice while the first selection is still awaiting
    // main-process completion.
    await waitFor(() => {
      expect(screen.getByTestId("subscription-providers:use-api-for-chat")).toBeDisabled();
      expect(screen.getByTestId("subscription-chooser:codex:provider-default")).toBeDisabled();
    });

    await act(async () => {
      pendingSelection.resolve({ ok: true, status: connectedStatus("kimi-code") });
      await pendingSelection.promise;
    });
    await waitFor(() => {
      expect(screen.getByTestId("subscription-providers:use-api-for-chat")).not.toBeDisabled();
    });
  });

  it("offers a connected provider's catalogue without anyone pressing anything", async () => {
    const subscriptionListModels = vi.fn(async (provider: SubscriptionRuntimeId) => ({
      ok: true as const,
      status: connectedStatus(provider),
      models: provider === "codex"
        ? [
          { id: "gpt-5.6-codex", displayName: "GPT-5.6 Codex", isDefault: true },
          { id: "gpt-5.4-mini", displayName: "GPT-5.4 mini", isDefault: false },
        ]
        : [],
    }));
    const subscriptionUseForChat = vi.fn(async (provider: SubscriptionRuntimeId) => ({
      ok: true as const,
      status: connectedStatus(provider),
    }));
    const api = {
      getSettings: vi.fn(async () => ({ llm: { activeChatRuntime: { kind: "api" as const } } })),
      onSettingsUpdated: vi.fn(() => () => {}),
      onSubscriptionRuntimeStatusUpdated: vi.fn(() => () => {}),
      subscriptionRuntimeStatus: vi.fn(async (provider: SubscriptionRuntimeId) => ({
        ok: true as const,
        status: connectedStatus(provider),
      })),
      subscriptionListModels,
      subscriptionUseForChat,
    } as unknown as AveApi;

    render(<SubscriptionProvidersController api={api} />);

    fireEvent.click(await screen.findByTestId("subscription-chooser:codex:gpt-5.4-mini"));
    await waitFor(() => {
      expect(subscriptionUseForChat).toHaveBeenCalledWith("codex", "gpt-5.4-mini");
    });
    // One ask per connection, not one per render.
    expect(subscriptionListModels.mock.calls.filter(([provider]) => provider === "codex"))
      .toHaveLength(1);
  });
});
