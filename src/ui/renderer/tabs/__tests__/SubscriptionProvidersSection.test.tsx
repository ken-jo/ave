import "../../../../../test/renderer/setup.js";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getLocale, setLocale } from "../../../../i18n/runtime.js";
import { loadLocaleMessages } from "../../../../i18n/messages/index.js";
import { CLAUDE_CODE_CLI_MINIMUM_VERSION } from "../../../../shared/claude-code-subscription.js";
import {
  subscriptionRuntimeDescriptor,
  subscriptionRuntimeInstallCommand,
  type SubscriptionRuntimeCapabilities,
  type SubscriptionRuntimeId,
} from "../../../../shared/subscription-runtime.js";
import {
  SignInMethodChoice,
  SubscriptionAuthControls,
  type SubscriptionProviderStatus,
  type SubscriptionProviderView,
} from "../SubscriptionProvidersSection.js";
import type { TerminalPlatform } from "../../components/terminal-keys.js";
import { handleTerminalAtRequests } from "../../utils/app-shell-requests.js";

const host = vi.hoisted(() => ({ platform: "darwin" as TerminalPlatform }));
vi.mock("../../components/terminal-keys.js", () => ({ terminalPlatform: () => host.platform }));

function renderProviders(
  providers: readonly SubscriptionProviderView[],
  actions: Parameters<typeof SubscriptionAuthControls>[0]["actions"],
) {
  return render(<SubscriptionProvidersSection providers={providers} actions={actions} />);
}

function runtimeCapabilities(
  overrides: Partial<SubscriptionRuntimeCapabilities> = {},
): SubscriptionRuntimeCapabilities {
  return {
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
    ...overrides,
  };
}

const connectedCodex = (overrides: Partial<SubscriptionProviderView> = {}): SubscriptionProviderView => ({
  descriptor: {
    id: "codex",
    label: "Codex",
    planName: "ChatGPT",
    cliName: "Codex CLI",
    executable: "discovered",
    description: "Use your existing ChatGPT subscription.",
    loginMethods: ["browser", "device-code"],
    supportsLogout: true,
  },
  status: {
    runtime: "ready",
    connection: "connected",
    models: [
      { id: "gpt-5.6-codex", label: "GPT-5.6 Codex", isDefault: true },
      { id: "gpt-5.4-mini", label: "GPT-5.4 mini" },
    ],
    capabilities: runtimeCapabilities(),
  },
  ...overrides,
});

let localeBeforeTest = getLocale();

beforeEach(() => {
  localeBeforeTest = getLocale();
  setLocale("en");
});

afterEach(() => {
  setLocale(localeBeforeTest);
});

/** The settings page draws the provider row itself — header, badges, state word, sub-line and refresh — so what ships from
 * this module is the sign-in half, and that is what these tests drive. */
function SubscriptionProvidersSection({
  providers,
  actions,
}: {
  providers: readonly SubscriptionProviderView[];
  actions: Parameters<typeof SubscriptionAuthControls>[0]["actions"];
}) {
  return (
    <div>
      {providers.map((provider) => (
        <SubscriptionAuthControls
          key={provider.descriptor.id}
          provider={provider}
          actions={actions}
        />
      ))}
    </div>
  );
}

describe("SubscriptionAuthControls", () => {
  it("shows reported plan gauges only while connected", () => {
    const status = connectedCodex().status;
    if (!status) throw new Error("Missing connected provider status");
    const planUsage = { observedAt: Date.now(), windows: [{ id: "codex:primary", usedPercent: 43 }] };
    const { rerender } = renderProviders([connectedCodex({ status: { ...status, planUsage } })], {});
    expect(screen.getByText("43% used")).toBeVisible();
    rerender(<SubscriptionProvidersSection providers={[connectedCodex({ status: {
      ...status, connection: "signed-out", planUsage,
    } })]} actions={{}} />);
    expect(screen.queryByTestId("subscription-plan-usage")).toBeNull();
  });

  it("carries nothing but sign-in: no header, no state word, no refresh, no model controls", () => {
    renderProviders([connectedCodex()], { refreshStatus: vi.fn(), useForChat: vi.fn(), logout: vi.fn() });

    // Every one of these belongs to the row the settings page draws, and having it here too is what gave one provider two
    // headers, two state words and two refresh buttons — each computing its own answer.
    for (const testId of [
      "subscription-provider:codex:refresh",
      "subscription-provider:codex:connection",
      "subscription-provider:codex:capabilities",
      "subscription-provider:codex:capability:chat",
      "subscription-provider:codex:load-models",
      "subscription-provider:codex:model-select",
      "subscription-provider:codex:use-for-chat",
      "subscription-provider:codex:active-selection",
    ]) {
      expect(screen.queryByTestId(testId)).toBeNull();
    }
    // ...and what it does carry is the half with no API-key counterpart.
    expect(screen.getByTestId("subscription-provider:codex:logout")).toBeInTheDocument();
  });

  it("supports common browser/device login, pending browser opening, cancellation, and logout actions", async () => {
    const beginLogin = vi.fn();
    const openLoginBrowser = vi.fn();
    const cancelLogin = vi.fn();
    const logout = vi.fn();
    const { rerender } = renderProviders([{
          ...connectedCodex(),
          status: {
            runtime: "ready",
            connection: "signed-out",
            capabilities: runtimeCapabilities({ chat: false }),
          },
        }], { beginLogin, openLoginBrowser, cancelLogin, logout });

    fireEvent.click(screen.getByTestId("subscription-provider:codex:login-browser"));
    fireEvent.click(screen.getByTestId("subscription-provider:codex:login-device-code"));
    await waitFor(() => {
      expect(beginLogin).toHaveBeenCalledWith("codex", "browser");
      expect(beginLogin).toHaveBeenCalledWith("codex", "device-code");
    });

    rerender(
      <SubscriptionProvidersSection
        providers={[{
          ...connectedCodex(),
          status: {
            runtime: "ready",
            connection: "pending",
            pendingLoginMethod: "device-code",
            pendingDeviceCode: "Q7KD-9P2M",
            canOpenLoginBrowser: true,
            capabilities: runtimeCapabilities({ chat: false }),
          },
        }]}
        actions={{ beginLogin, openLoginBrowser, cancelLogin, logout }}
      />,
    );

    expect(screen.getByTestId("subscription-provider:codex:device-code")).toHaveTextContent("Q7KD-9P2M");
    fireEvent.click(screen.getByTestId("subscription-provider:codex:open-login-browser"));
    fireEvent.click(screen.getByTestId("subscription-provider:codex:cancel-login"));
    await waitFor(() => {
      expect(openLoginBrowser).toHaveBeenCalledWith("codex");
      expect(cancelLogin).toHaveBeenCalledWith("codex");
    });

    rerender(
      <SubscriptionProvidersSection
        providers={[connectedCodex()]}
        actions={{ logout }}
      />,
    );
    fireEvent.click(screen.getByTestId("subscription-provider:codex:logout"));
    await waitFor(() => expect(logout).toHaveBeenCalledWith("codex"));
  });

  it("never renders URL, token, or raw CLI output fields outside the browser-safe contract", () => {
    const authUrl = "https://auth.example.test/authorize?one-time-secret";
    const token = "secret-access-token";
    const rawCliOutput = "runtime stderr: bearer token=secret-access-token";
    const unsafeProvider = {
      ...connectedCodex(),
      descriptor: {
        ...connectedCodex().descriptor,
        authUrl,
        accessToken: token,
      },
      status: {
        ...connectedCodex().status,
        rawCliOutput,
        verificationUrl: authUrl,
      },
    } as unknown as SubscriptionProviderView;

    renderProviders([unsafeProvider], {});

    expect(document.body).not.toHaveTextContent(authUrl);
    expect(document.body).not.toHaveTextContent(token);
    expect(document.body).not.toHaveTextContent(rawCliOutput);
  });

  it("rejects a device code that looks like a URL or bearer token", () => {
    renderProviders([{
          ...connectedCodex(),
          status: {
            runtime: "ready",
            connection: "pending",
            pendingLoginMethod: "device-code",
            pendingDeviceCode: "https://auth.example.test/secret-token",
            capabilities: runtimeCapabilities({ chat: false }),
          },
        }], {});

    expect(screen.queryByTestId("subscription-provider:codex:device-code")).toBeNull();
    expect(document.body).not.toHaveTextContent("https://auth.example.test/secret-token");
  });

  /** The view the settings controller builds from the shared descriptor. */
  function viewFor(runtimeId: SubscriptionRuntimeId, status: SubscriptionProviderStatus): SubscriptionProviderView {
    const descriptor = subscriptionRuntimeDescriptor(runtimeId);
    return {
      descriptor: {
        id: descriptor.id,
        label: descriptor.label,
        planName: descriptor.planName,
        cliName: descriptor.cliName,
        description: "",
        loginMethods: descriptor.loginMethods,
        executable: descriptor.executable,
        supportsLogout: descriptor.supportsManagedLogout,
        ...(descriptor.minimumVersion ? { minimumVersion: descriptor.minimumVersion } : {}),
        ...(descriptor.installGuidance ? { installGuidance: descriptor.installGuidance } : {}),
      },
      status,
    };
  }

  const PICKER_TEST_IDS = ["configure-runtime", "change-runtime", "forget-runtime"] as const;

  it.each(["claude-code", "kimi-code", "grok-build"] as const)(
    "offers sign-in for a found signed-out runtime (%s)",
    (runtimeId) => {
      const beginLogin = vi.fn();
      renderProviders([viewFor(runtimeId, { runtime: "unverified", connection: "signed-out" })], { beginLogin, verifyRuntime: vi.fn() });

      expect(screen.queryByTestId(`subscription-provider:${runtimeId}:verify-runtime`)).toBeNull();
      for (const method of subscriptionRuntimeDescriptor(runtimeId).loginMethods) {
        fireEvent.click(screen.getByTestId(`subscription-provider:${runtimeId}:login-${method}`));
        expect(beginLogin).toHaveBeenCalledWith(runtimeId, method);
      }
    },
  );

  it.each([
    ["not-configured", "signed-out"],
    ["unavailable", "signed-out"],
    ["checking", "signed-out"],
    ["unverified", "unknown"],
    ["unverified", "connected"],
  ] as const)("does not offer sign-in for %s and %s", (runtime, connection) => {
    renderProviders([viewFor("claude-code", { runtime, connection })], { beginLogin: vi.fn(), verifyRuntime: vi.fn() });
    expect(screen.queryByTestId("subscription-provider:claude-code:login-browser")).toBeNull();
    if (runtime === "unverified") {
      expect(screen.getByTestId("subscription-provider:claude-code:verify-runtime")).toBeInTheDocument();
    }
  });

  it("keeps Verify for a connected, ready runtime until it is proven, so a failed first-turn proof can be retried", () => {
    const verifyRuntime = vi.fn();
    const { unmount } = renderProviders([viewFor("codex", { runtime: "ready", connection: "connected", capabilities: runtimeCapabilities({ chat: false }) })], {
      beginLogin: vi.fn(),
      verifyRuntime,
    });
    fireEvent.click(screen.getByTestId("subscription-provider:codex:verify-runtime"));
    expect(verifyRuntime).toHaveBeenCalledWith("codex");
    unmount();

    renderProviders([viewFor("codex", { runtime: "ready", connection: "connected", capabilities: runtimeCapabilities({ chat: true }) })], {
      beginLogin: vi.fn(),
      verifyRuntime: vi.fn(),
    });
    expect(screen.queryByTestId("subscription-provider:codex:verify-runtime")).toBeNull();
  });

  it.each([
    ["codex", "Install the Codex CLI to sign in with your ChatGPT plan.", "curl -fsSL https://chatgpt.com/codex/install.sh | sh"],
    ["claude-code", "Install the Claude Code CLI to sign in with your Claude plan.", "curl -fsSL https://claude.ai/install.sh | bash"],
  ] as const)("shows %s install guidance and Check again, never a file picker, while no CLI is found", (runtimeId, heading, command) => {
    const refreshStatus = vi.fn();
    const configureRuntime = vi.fn();
    renderProviders([viewFor(runtimeId, { runtime: "not-configured", connection: "signed-out" })], { refreshStatus, configureRuntime, forgetRuntime: vi.fn(), beginLogin: vi.fn() });

    const guidance = screen.getByTestId(`subscription-provider:${runtimeId}:install-guidance`);
    expect(guidance).toHaveTextContent(heading);
    expect(guidance).toHaveTextContent(command);
    expect(guidance).toHaveTextContent(subscriptionRuntimeDescriptor(runtimeId).installGuidance!.documentationUrl);
    for (const id of PICKER_TEST_IDS) {
      expect(screen.queryByTestId(`subscription-provider:${runtimeId}:${id}`)).toBeNull();
    }
    expect(screen.queryByTestId(`subscription-provider:${runtimeId}:login-browser`)).toBeNull();
    // Nothing on the card asks the user to pick or browse to a file.
    expect(document.body).not.toHaveTextContent(/select (it|official runtime)|choose a/i);

    fireEvent.click(screen.getByTestId(`subscription-provider:${runtimeId}:check-again`));
    expect(refreshStatus).toHaveBeenCalledWith(runtimeId);
    expect(configureRuntime).not.toHaveBeenCalled();
  });

  describe("install commands", () => {
    const missing = { runtime: "not-configured", connection: "signed-out" } as const;
    const rows = (runtimeId: SubscriptionRuntimeId) =>
      [...screen.getByTestId(`subscription-provider:${runtimeId}:install-guidance`).querySelectorAll("dl > div")]
        .map((row) => [row.querySelector("dt")?.textContent, row.querySelector("code")?.textContent]);

    afterEach(() => { host.platform = "darwin"; });

    it.each([
      ["darwin", "claude-code", [["Install script", "curl -fsSL https://claude.ai/install.sh | bash"], ["Homebrew", "brew install --cask claude-code"]]],
      ["win32", "claude-code", [["PowerShell", "irm https://claude.ai/install.ps1 | iex"], ["WinGet", "winget install Anthropic.ClaudeCode"]]],
      ["linux", "claude-code", [["Install script", "curl -fsSL https://claude.ai/install.sh | bash"]]],
      ["darwin", "codex", [["Install script", "curl -fsSL https://chatgpt.com/codex/install.sh | sh"], ["npm", "npm install -g @openai/codex"], ["Homebrew", "brew install --cask codex"]]],
      ["win32", "codex", [["PowerShell", "powershell -ExecutionPolicy ByPass -c \"irm https://chatgpt.com/codex/install.ps1 | iex\""], ["npm", "npm install -g @openai/codex"]]],
      ["linux", "codex", [["Install script", "curl -fsSL https://chatgpt.com/codex/install.sh | sh"], ["npm", "npm install -g @openai/codex"]]],
    ] as const)("shows only the commands for %s (%s)", (platform, runtimeId, expected) => {
      host.platform = platform;
      renderProviders([viewFor(runtimeId, missing)], {});
      expect(rows(runtimeId)).toEqual(expected);
    });

    it("copies the exact command and confirms on that button only", async () => {
      const writeText = vi.fn(async () => undefined);
      vi.stubGlobal("navigator", Object.create(navigator, { clipboard: { value: { writeText } } }));
      try {
        renderProviders([viewFor("claude-code", missing)], {});
        fireEvent.click(screen.getByRole("button", { name: "Copy command: brew install --cask claude-code" }));
        expect(writeText).toHaveBeenCalledExactlyOnceWith("brew install --cask claude-code");
        expect(await screen.findByRole("button", { name: "Copied command: brew install --cask claude-code" })).toHaveTextContent("Copied");
        expect(screen.getByRole("button", { name: "Copy command: curl -fsSL https://claude.ai/install.sh | bash" })).toBeInTheDocument();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    /** jsdom marks every dispatched event untrusted, so the user's own press is handed to the button's handler. */
    function press(button: HTMLElement, detail = 1): void {
      const key = Object.keys(button).find((name) => name.startsWith("__reactProps$"));
      const props = (button as unknown as Record<string, { onClick(event: unknown): void }>)[key ?? ""];
      if (!props) throw new Error("the button has no React props");
      act(() => props.onClick({ nativeEvent: { isTrusted: true }, detail }));
    }

    it.each(["darwin", "win32", "linux"] as const)("asks for a terminal running exactly the command shown (%s)", (platform) => {
      host.platform = platform;
      const requested = vi.fn();
      const unregister = handleTerminalAtRequests(requested);
      try {
        for (const runtimeId of ["codex", "claude-code"] as const) {
          const { unmount } = renderProviders([viewFor(runtimeId, missing)], {});
          for (const [, command] of rows(runtimeId)) {
            requested.mockClear();
            press(screen.getByRole("button", { name: `Run in terminal: ${command}` }));
            const request = requested.mock.calls[0]?.[0];
            // A place in the shared table, never the text itself.
            expect(request).toEqual({ installCommand: { runtimeId, commandIndex: expect.any(Number) } });
            expect(subscriptionRuntimeInstallCommand(runtimeId, request.installCommand.commandIndex)).toBe(command);
          }
          unmount();
        }
      } finally {
        unregister();
      }
    });

    it("runs once for a double-click, and for a key press", () => {
      const requested = vi.fn();
      const unregister = handleTerminalAtRequests(requested);
      try {
        renderProviders([viewFor("claude-code", missing)], {});
        const run = screen.getByRole("button", { name: "Run in terminal: brew install --cask claude-code" });
        press(run, 1);
        press(run, 2);
        expect(requested).toHaveBeenCalledTimes(1);
        press(run, 0);
        expect(requested).toHaveBeenCalledTimes(2);
      } finally {
        unregister();
      }
    });

    it("ignores a synthetic click, and says when no terminal could be opened", () => {
      const requested = vi.fn();
      const unregister = handleTerminalAtRequests(requested);
      renderProviders([viewFor("claude-code", missing)], {});
      const run = screen.getByRole("button", { name: "Run in terminal: brew install --cask claude-code" });
      fireEvent.click(run);
      unregister();
      expect(requested).not.toHaveBeenCalled();
      expect(screen.queryByRole("alert")).toBeNull();
      press(run);
      expect(screen.getByRole("alert")).toHaveTextContent("A terminal could not be opened here.");
    });

    it("refuses a command that is not in the table", () => {
      expect(() => subscriptionRuntimeInstallCommand("claude-code", 99)).toThrow("no install command");
      expect(() => subscriptionRuntimeInstallCommand("kimi-code", 0)).toThrow("no install command");
    });

    it("names the buttons in Korean", async () => {
      await loadLocaleMessages("ko");
      setLocale("ko");
      renderProviders([viewFor("claude-code", missing)], {});
      expect(screen.getByRole("button", { name: "명령 복사: brew install --cask claude-code" })).toHaveTextContent("복사");
      expect(screen.getByRole("button", { name: "터미널에서 실행: brew install --cask claude-code" })).toHaveTextContent("터미널에서 실행");
      expect(rows("claude-code")[0]?.[0]).toBe("설치 스크립트");
    });
  });

  it("names the required Codex CLI version in the install guidance", () => {
    const codex = subscriptionRuntimeDescriptor("codex");
    renderProviders([viewFor("codex", { runtime: "not-configured", connection: "signed-out" })], { refreshStatus: vi.fn() });
    expect(screen.getByTestId("subscription-provider:codex:install-guidance"))
      .toHaveTextContent(`Codex CLI ${codex.minimumVersion}+ required.`);
  });

  it("says the found CLI and offers sign-in, with no runtime picker", () => {
    const beginLogin = vi.fn();
    renderProviders([viewFor("codex", { runtime: "ready", connection: "signed-out", version: "0.163.0" })], { beginLogin, configureRuntime: vi.fn(), forgetRuntime: vi.fn(), refreshStatus: vi.fn() });
    expect(screen.getByTestId("subscription-provider:codex:cli-found"))
      .toHaveTextContent("Using the sign-in tool on this computer (version 0.163.0).");
    for (const id of PICKER_TEST_IDS) expect(screen.queryByTestId(`subscription-provider:codex:${id}`)).toBeNull();
    expect(screen.queryByTestId("subscription-provider:codex:install-guidance")).toBeNull();
    fireEvent.click(screen.getByTestId("subscription-provider:codex:login-browser"));
    expect(beginLogin).toHaveBeenCalledWith("codex", "browser");
  });

  it("says which Codex CLI version is required when the found one is too old or incompatible, with update steps", () => {
    const codex = subscriptionRuntimeDescriptor("codex");
    const refreshStatus = vi.fn();
    const view = (errorCode: "subscription-runtime-version-unsupported" | "subscription-runtime-incompatible" | "subscription-runtime-unsafe-location", version: string | null) =>
      viewFor("codex", { runtime: "unavailable", connection: "unknown", version, errorCode });
    const { rerender } = renderProviders([view("subscription-runtime-version-unsupported", "0.151.0")], { refreshStatus });
    expect(screen.getByTestId("subscription-provider:codex:error"))
      .toHaveTextContent("The installed CLI is older than Ave supports.");
    expect(screen.getByTestId("subscription-provider:codex:minimum-version"))
      .toHaveTextContent(`Codex CLI ${codex.minimumVersion}+ required (found 0.151.0).`);
    expect(screen.getByTestId("subscription-provider:codex:update-guidance"))
      .toHaveTextContent("The Codex CLI on this computer is too old for Ave.");
    expect(screen.queryByTestId("subscription-provider:codex:install-guidance")).toBeNull();
    expect(screen.queryByTestId("subscription-provider:codex:cli-found")).toBeNull();
    fireEvent.click(screen.getByTestId("subscription-provider:codex:check-again"));
    expect(refreshStatus).toHaveBeenCalledWith("codex");

    rerender(<SubscriptionProvidersSection providers={[view("subscription-runtime-incompatible", null)]} actions={{ refreshStatus }} />);
    expect(screen.getByTestId("subscription-provider:codex:error"))
      .toHaveTextContent("does not support everything Ave needs");
    expect(screen.getByTestId("subscription-provider:codex:minimum-version"))
      .toHaveTextContent(`Codex CLI ${codex.minimumVersion}+ required.`);
    expect(screen.getByTestId("subscription-provider:codex:update-guidance")).toBeInTheDocument();
    rerender(<SubscriptionProvidersSection providers={[view("subscription-runtime-unsafe-location", null)]} actions={{ refreshStatus }} />);
    expect(screen.getByTestId("subscription-provider:codex:error"))
      .toHaveTextContent("must not be writable by other users");
    expect(screen.queryByTestId("subscription-provider:codex:minimum-version")).toBeNull();
  });

  it.each([
    ["en", "This subscription needs the provider's native program, not its npm package. For Claude Code, run claude install or use its official installer; for Kimi Code, use its official installer and choose the new file. Then remove the npm copy and check again."],
    ["ko", "이 구독에는 npm 패키지가 아니라 제공사의 네이티브 프로그램이 필요합니다. Claude Code는 claude install 또는 공식 설치 프로그램으로 설치하고, Kimi Code는 공식 설치 프로그램으로 설치한 뒤 새 파일을 선택하세요. 그다음 npm으로 설치한 복사본을 제거하고 다시 확인하세요."],
  ] as const)("explains manual native migration and offers recheck in %s", async (locale, message) => {
    await loadLocaleMessages(locale);
    setLocale(locale);
    const refreshStatus = vi.fn();
    const beginLogin = vi.fn();
    renderProviders([viewFor("claude-code", { runtime: "unavailable", connection: "unknown", errorCode: "subscription-runtime-native-required" })], { refreshStatus, beginLogin });
    expect(screen.getByTestId("subscription-provider:claude-code:error")).toHaveTextContent(message);
    const guidance = screen.getByTestId("subscription-provider:claude-code:native-install-guidance");
    expect(guidance).toHaveTextContent("claude install");
    expect(guidance).toHaveTextContent("npm uninstall -g @anthropic-ai/claude-code");
    expect(guidance).toHaveTextContent("https://code.claude.com/docs/en/setup");
    expect(guidance).not.toHaveTextContent("npm install");
    expect(screen.queryByTestId("subscription-provider:claude-code:login-browser")).toBeNull();
    expect(beginLogin).not.toHaveBeenCalled();
    const migration = within(screen.getByTestId("subscription-provider:claude-code:migration-commands"));
    expect([...migration.getAllByTestId(/:run-command:/)].map((button) => button.getAttribute("aria-label")?.split(": ")[1]))
      .toEqual(["claude install", "npm uninstall -g @anthropic-ai/claude-code"]);
    // Beyond the commands' own buttons there is nothing but the recheck.
    expect(within(guidance).getAllByRole("button").filter((button) => !/:(copy|run)-command:/.test(button.dataset.testid ?? "")))
      .toEqual([screen.getByTestId("subscription-provider:claude-code:check-again")]);
    expect(refreshStatus).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("subscription-provider:claude-code:check-again"));
    expect(refreshStatus).toHaveBeenCalledWith("claude-code");
  });

  it.each([
    ["en", "The subscription runtime publisher could not be verified. Follow the official setup guide to verify or reinstall it, then check again."],
    ["ko", "구독 실행 환경의 배포자를 확인할 수 없습니다. 공식 설치 안내에 따라 서명을 확인하거나 다시 설치한 뒤 다시 확인하세요."],
  ] as const)("offers publisher verification guidance without login in %s", async (locale, message) => {
    await loadLocaleMessages(locale);
    setLocale(locale);
    const refreshStatus = vi.fn();
    const beginLogin = vi.fn();
    renderProviders([viewFor("claude-code", { runtime: "unavailable", connection: "unknown", errorCode: "subscription-runtime-unauthenticated" })], { refreshStatus, beginLogin });
    expect(screen.getByTestId("subscription-provider:claude-code:error")).toHaveTextContent(message);
    const guidance = screen.getByTestId("subscription-provider:claude-code:publisher-verification-guidance");
    expect(guidance).toHaveTextContent("https://code.claude.com/docs/en/setup");
    expect(screen.queryByTestId("subscription-provider:claude-code:login-browser")).toBeNull();
    expect(screen.queryByTestId("subscription-provider:claude-code:cli-unavailable")).toBeNull();
    expect(beginLogin).not.toHaveBeenCalled();
    expect(guidance).not.toHaveTextContent("claude install");
    expect(within(guidance).getAllByRole("button").filter((button) => !/:(copy|run)-command:/.test(button.dataset.testid ?? "")))
      .toEqual([screen.getByTestId("subscription-provider:claude-code:check-again")]);
    expect(refreshStatus).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("subscription-provider:claude-code:check-again"));
    expect(refreshStatus).toHaveBeenCalledWith("claude-code");
  });

  it("shows a found Claude Code CLI that lacks what Ave passes as an update, not a picker", () => {
    renderProviders([viewFor("claude-code", { runtime: "unavailable", connection: "unknown", errorCode: "subscription-runtime-incompatible" })], { refreshStatus: vi.fn(), configureRuntime: vi.fn() });
    expect(screen.getByTestId("subscription-provider:claude-code:update-guidance"))
      .toHaveTextContent("The Claude Code CLI on this computer is too old for Ave.");
    expect(screen.getByTestId("subscription-provider:claude-code:check-again")).toBeInTheDocument();
    for (const id of PICKER_TEST_IDS) expect(screen.queryByTestId(`subscription-provider:claude-code:${id}`)).toBeNull();
  });

  it("says which Claude Code release is required when the authenticated one is below the supported minimum", () => {
    const claude = subscriptionRuntimeDescriptor("claude-code");
    expect(claude.minimumVersion).toBe(CLAUDE_CODE_CLI_MINIMUM_VERSION);
    renderProviders([viewFor("claude-code", { runtime: "unavailable", connection: "unknown", version: "2.1.88", errorCode: "subscription-runtime-version-unsupported" })],
      { refreshStatus: vi.fn() });
    expect(screen.getByTestId("subscription-provider:claude-code:minimum-version"))
      .toHaveTextContent(`Claude Code CLI ${CLAUDE_CODE_CLI_MINIMUM_VERSION}+ required (found 2.1.88).`);
    expect(screen.getByTestId("subscription-provider:claude-code:update-guidance")).toBeInTheDocument();
    expect(screen.queryByTestId("subscription-provider:claude-code:login-browser")).toBeNull();
  });

  it.each([
    ["en", "The subscription runtime release could not be verified: on Linux, Ave checks Anthropic's signed release manifest from downloads.claude.ai, and that host could not be reached. Allow HTTPS access to downloads.claude.ai (directly or through the system proxy), then check again. Verification has no offline bypass."],
    ["ko", "구독 실행 환경의 릴리스를 확인하지 못했습니다. Linux에서는 downloads.claude.ai에서 Anthropic이 서명한 릴리스 매니페스트를 받아 확인하는데, 이 호스트에 연결할 수 없었습니다. downloads.claude.ai로의 HTTPS 연결(직접 또는 시스템 프록시 경유)을 허용한 뒤 다시 확인하세요. 오프라인으로 확인을 건너뛰는 방법은 없습니다."],
  ] as const)("names the release host and offers Check again when signed release metadata is unreachable in %s", async (locale, message) => {
    await loadLocaleMessages(locale);
    setLocale(locale);
    const refreshStatus = vi.fn();
    renderProviders([viewFor("claude-code", { runtime: "unavailable", connection: "unknown", errorCode: "subscription-runtime-release-metadata-unavailable" })],
      { refreshStatus, beginLogin: vi.fn() });
    expect(screen.getByTestId("subscription-provider:claude-code:error")).toHaveTextContent(message);
    expect(screen.queryByTestId("subscription-provider:claude-code:publisher-verification-guidance")).toBeNull();
    expect(screen.queryByTestId("subscription-provider:claude-code:login-browser")).toBeNull();
    fireEvent.click(screen.getByTestId("subscription-provider:claude-code:check-again"));
    expect(refreshStatus).toHaveBeenCalledWith("claude-code");
  });

  it("offers Check again when a found CLI could not be used for another reason", () => {
    const refreshStatus = vi.fn();
    renderProviders([viewFor("claude-code", { runtime: "unavailable", connection: "unknown" })], { refreshStatus });
    expect(screen.getByTestId("subscription-provider:claude-code:cli-unavailable"))
      .toHaveTextContent("The sign-in tool on this computer could not be used just now.");
    fireEvent.click(screen.getByTestId("subscription-provider:claude-code:check-again"));
    expect(refreshStatus).toHaveBeenCalledWith("claude-code");
  });

  it.each(["en", "ko"] as const)("keeps ordinary and transient sign-in states neutral in %s", async (locale) => {
    await loadLocaleMessages(locale);
    setLocale(locale);
    const { rerender } = renderProviders([], { refreshStatus: vi.fn() });
    for (const runtimeId of ["codex", "claude-code"] as const) {
      for (const connection of ["signed-out", "connected"] as const) {
        rerender(
          <SubscriptionProvidersSection
            providers={[viewFor(runtimeId, { runtime: "ready", connection, version: "1.2.3" })]}
            actions={{ beginLogin: vi.fn(), logout: vi.fn() }}
          />,
        );
        expect(screen.getByTestId(`subscription-provider:${runtimeId}:cli-found`)).toHaveTextContent(
          locale === "en"
            ? "Using the sign-in tool on this computer (version 1.2.3)."
            : "이 컴퓨터의 로그인 도구를 사용합니다 (버전 1.2.3).",
        );
        expect(document.body).not.toHaveTextContent(/Codex|Claude Code/);
      }
      rerender(
        <SubscriptionProvidersSection
          providers={[viewFor(runtimeId, { runtime: "unavailable", connection: "unknown", errorCode: "subscription-runtime-unavailable" })]}
          actions={{ refreshStatus: vi.fn() }}
        />,
      );
      expect(screen.getByTestId(`subscription-provider:${runtimeId}:cli-unavailable`)).toHaveTextContent(
        locale === "en"
          ? "The sign-in tool on this computer could not be used just now."
          : "이 컴퓨터의 로그인 도구를 지금 사용할 수 없습니다.",
      );
      expect(document.body).not.toHaveTextContent(/Codex|Claude Code/);
      rerender(
        <SubscriptionProvidersSection
          providers={[viewFor(runtimeId, { runtime: "unavailable", connection: "unknown", version: "1.2.3", errorCode: "subscription-runtime-incompatible" })]}
          actions={{ refreshStatus: vi.fn() }}
        />,
      );
      expect(screen.getByRole("alert")).not.toHaveTextContent(/Codex|Claude Code/);
      expect(screen.getByTestId(`subscription-provider:${runtimeId}:update-guidance`))
        .toHaveTextContent(subscriptionRuntimeDescriptor(runtimeId).cliName);
    }
  });

  it("keeps the official runtime picker for a runtime whose executable the user selects (control)", () => {
    const configureRuntime = vi.fn();
    renderProviders([viewFor("kimi-code", { runtime: "not-configured", connection: "signed-out" })], { configureRuntime, refreshStatus: vi.fn() });
    fireEvent.click(screen.getByTestId("subscription-provider:kimi-code:configure-runtime"));
    expect(configureRuntime).toHaveBeenCalledWith("kimi-code");
    expect(screen.queryByTestId("subscription-provider:kimi-code:check-again")).toBeNull();
  });
});

describe("SignInMethodChoice", () => {
  it.each([
    ["en", "Billed to your own ChatGPT subscription, not an API key."],
    ["ko", "API 키가 아닌 본인의 ChatGPT 구독으로 청구됩니다."],
  ] as const)("discloses the subscription billing route before selection in %s, with no API key option", async (locale, subscriptionBilling) => {
    await loadLocaleMessages(locale);
    setLocale(locale);
    render(<SignInMethodChoice rowId="codex" subscriptionPlanName="ChatGPT" pairedPlanName="ChatGPT" value={null} onChange={vi.fn()} />);
    const group = screen.getByTestId("llm-tab:sign-in-method:codex");
    const billingDisclosures = within(group).getAllByText(subscriptionBilling);
    expect(billingDisclosures).toHaveLength(2);
    for (const disclosure of billingDisclosures) expect(disclosure).toBeVisible();
    expect(within(group).getByTestId("llm-tab:sign-in-method:codex:subscription")).toHaveAccessibleDescription(subscriptionBilling);
    expect(within(group).getByTestId("llm-tab:sign-in-method:codex:plan")).toHaveAccessibleDescription(subscriptionBilling);
    expect(within(group).queryByTestId("llm-tab:sign-in-method:codex:api")).not.toBeInTheDocument();
    expect(within(group).getAllByRole("radio")).toHaveLength(2);
    for (const radio of within(group).getAllByRole("radio")) expect(radio).toHaveAttribute("aria-checked", "false");
  });

  it("asks with nothing chosen, then reports the sign-in picked", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <SignInMethodChoice rowId="codex" subscriptionPlanName="ChatGPT" pairedPlanName="ChatGPT" value={null} onChange={onChange} />,
    );
    const subscription = screen.getByTestId("llm-tab:sign-in-method:codex:subscription");
    const plan = screen.getByTestId("llm-tab:sign-in-method:codex:plan");
    expect(screen.getByRole("radiogroup", { name: "How do you want to sign in?" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "ChatGPT subscription" })).toBe(subscription);
    expect(screen.getByRole("radio", { name: "ChatGPT plan (Sign in with ChatGPT)" })).toBe(plan);
    expect(subscription).toHaveAttribute("aria-checked", "false");
    expect(plan).toHaveAttribute("aria-checked", "false");

    fireEvent.click(plan);
    expect(onChange).toHaveBeenLastCalledWith("plan");
    rerender(<SignInMethodChoice rowId="codex" subscriptionPlanName="ChatGPT" pairedPlanName="ChatGPT" value="plan" onChange={onChange} />);
    expect(plan).toHaveAttribute("aria-checked", "true");
    expect(subscription).toHaveAttribute("aria-checked", "false");
    // Both options are buttons in one radio group, so Tab reaches the group and the arrow keys move between them (driven with
    // real key events in the CDP check; jsdom does not run Radix's roving focus).
    expect(subscription.tagName).toBe("BUTTON");
    expect(plan.tagName).toBe("BUTTON");
  });

  it("selects nothing for a method it does not offer", () => {
    render(<SignInMethodChoice rowId="codex" subscriptionPlanName="ChatGPT" pairedPlanName="ChatGPT" value="api" onChange={vi.fn()} />);
    for (const radio of screen.getAllByRole("radio")) expect(radio).toHaveAttribute("aria-checked", "false");
  });

  it("names the plan by the provider's brand", () => {
    render(<SignInMethodChoice rowId="claude" subscriptionPlanName="Claude" pairedPlanName="Claude" value="subscription" onChange={vi.fn()} />);
    expect(screen.getByRole("radio", { name: "Claude subscription" })).toHaveAttribute("aria-checked", "true");
  });
});

describe("subscription account and credential disclosure", () => {
  it("discloses the account and the installed CLI credential boundary", () => {
    const claude: SubscriptionProviderView = {
      descriptor: { id: "claude-code", label: "Claude Code", planName: "Claude", cliName: "Claude Code CLI", executable: "discovered", description: "", loginMethods: ["browser"], supportsLogout: true },
      status: { runtime: "ready", connection: "connected", models: [], capabilities: runtimeCapabilities() },
    };
    renderProviders([claude, connectedCodex()], {});
    expect(screen.getByTestId("subscription-provider:claude-code:billing-disclosure")).toHaveTextContent(
      "Uses your own Claude subscription through the sign-in tool on this computer; Ave never sees or stores your Claude credentials.",
    );
    // Only the runtime reached through the user's own CLI carries it.
    expect(screen.queryByTestId("subscription-provider:codex:billing-disclosure")).toBeNull();
  });
});

describe("SubscriptionAuthControls for ChatGPT plan usage", () => {
  const planView = (status: SubscriptionProviderStatus): SubscriptionProviderView => {
    const descriptor = subscriptionRuntimeDescriptor("chatgpt-plan");
    return {
      descriptor: {
        id: "chatgpt-plan",
        label: descriptor.label,
        planName: descriptor.planName,
        cliName: descriptor.cliName,
        executable: descriptor.executable,
        description: "",
        loginMethods: descriptor.loginMethods,
        supportsLogout: descriptor.supportsManagedLogout,
      },
      status,
    };
  };

  it("offers Continue with ChatGPT and explains plan billing, with no runtime picker", () => {
    const beginLogin = vi.fn();
    renderProviders([planView({ runtime: "ready", connection: "signed-out" })], {
      beginLogin,
      configureRuntime: vi.fn(),
      forgetRuntime: vi.fn(),
    });
    const login = screen.getByTestId("subscription-provider:chatgpt-plan:login-browser");
    expect(login).toHaveTextContent("Continue with ChatGPT");
    expect(screen.queryByTestId("subscription-provider:chatgpt-plan:login-device-code")).not.toBeInTheDocument();
    expect(screen.queryByTestId("subscription-provider:chatgpt-plan:configure-runtime")).not.toBeInTheDocument();
    expect(screen.queryByTestId("subscription-provider:chatgpt-plan:change-runtime")).not.toBeInTheDocument();
    expect(screen.getByTestId("subscription-provider:chatgpt-plan:billing-disclosure")).toHaveTextContent(/separate from API-key charges/);
    fireEvent.click(login);
    expect(beginLogin).toHaveBeenCalledWith("chatgpt-plan", "browser");
  });

  it.each([
    ["en", "Using Example plan"],
    ["ko", "Example 플랜 사용 중"],
  ])("uses the runtime's plan name in the %s signed-in status", (locale, label) => {
    setLocale(locale);
    const plan = planView({ runtime: "ready", connection: "connected", capabilities: runtimeCapabilities({ images: false }) });
    renderProviders([{ ...plan, descriptor: { ...plan.descriptor, planName: "Example" } }], {});
    expect(screen.getByTestId("subscription-provider:chatgpt-plan:plan-in-use").textContent).toBe(label);
  });

  it("shows the plan in use with Manage usage once signed in", () => {
    const manageUsage = vi.fn();
    const logout = vi.fn();
    renderProviders([planView({ runtime: "ready", connection: "connected", capabilities: runtimeCapabilities({ images: false }) })], {
      manageUsage,
      logout,
    });
    expect(screen.getByTestId("subscription-provider:chatgpt-plan:plan-in-use")).toHaveTextContent("Using ChatGPT plan");
    fireEvent.click(screen.getByTestId("subscription-provider:chatgpt-plan:manage-usage"));
    expect(manageUsage).toHaveBeenCalledWith("chatgpt-plan");
    fireEvent.click(screen.getByTestId("subscription-provider:chatgpt-plan:logout"));
    expect(logout).toHaveBeenCalledWith("chatgpt-plan");
  });

  it("welcomes the first plan sign-in once, and Got it dismisses it", () => {
    const acknowledgeNotice = vi.fn();
    renderProviders([planView({
      runtime: "ready", connection: "connected", capabilities: runtimeCapabilities({ images: false }), notice: "welcome",
    })], { acknowledgeNotice });
    const dialog = screen.getByTestId("subscription-provider:chatgpt-plan:welcome");
    expect(dialog).toHaveTextContent("You're using your ChatGPT plan");
    fireEvent.click(screen.getByTestId("subscription-provider:chatgpt-plan:welcome-got-it"));
    expect(acknowledgeNotice).toHaveBeenCalledWith("chatgpt-plan");
  });

  it.each([
    ["revocation-unconfirmed", /disconnect Ave in ChatGPT settings/],
    ["reconnect-required", /sign in again/],
    ["plan-usage-disabled", /allow plan usage/],
    ["declined", /not allowed in the browser/],
    ["account-mismatch", /different ChatGPT account or workspace/],
    ["state-mismatch", /did not belong to this attempt/],
  ] as const)("explains the %s notice and lets it be dismissed", (notice, text) => {
    const acknowledgeNotice = vi.fn();
    renderProviders([planView({ runtime: "ready", connection: "signed-out", notice })], { acknowledgeNotice, beginLogin: vi.fn() });
    expect(screen.getByTestId("subscription-provider:chatgpt-plan:notice")).toHaveTextContent(text);
    fireEvent.click(screen.getByTestId("subscription-provider:chatgpt-plan:notice-dismiss"));
    expect(acknowledgeNotice).toHaveBeenCalledWith("chatgpt-plan");
  });

  it("says plainly when plan sign-in is not configured", () => {
    renderProviders([planView({ runtime: "not-configured", connection: "unknown" })], { beginLogin: vi.fn() });
    expect(screen.getByTestId("subscription-provider:chatgpt-plan:not-configured")).toBeInTheDocument();
    expect(screen.queryByTestId("subscription-provider:chatgpt-plan:login-browser")).not.toBeInTheDocument();
  });
});
