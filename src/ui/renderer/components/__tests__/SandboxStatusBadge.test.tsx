// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { assert, beforeEach, describe, expect, it, vi } from "vitest";
import type { SandboxCapabilityInfo, SandboxWindowsExtensionPlan } from "../../../../shared/sandbox-capability-info.js";
import { buildHostShellExecutionPlan, getHostShellExecutionPlanAuditProjection } from "../../../../permissions/host-shell-execution-plan.js";
import { setLocale, t } from "../../../../i18n/runtime.js";
import { I18nProvider } from "../../../../i18n/react.js";
import { SandboxStatusBadge } from "../SandboxStatusBadge.js";
import { useSandboxCapability } from "../../hooks/use-sandbox-capability.js";

function capability({
  platform = "darwin",
  requestedSandbox = true,
  active = false,
  unconfinedShellDenied = false,
}: {
  platform?: NodeJS.Platform;
  requestedSandbox?: boolean;
  active?: boolean;
  unconfinedShellDenied?: boolean;
} = {}): SandboxCapabilityInfo {
  const confines = { filesystem: active, process: active && platform !== "win32", network: active };
  const plan = buildHostShellExecutionPlan({
    platform,
    requestedSandbox,
    unconfinedShellDenied,
    activeCapability: { kind: active ? "asrt" : "none", platform, confidence: "verified", reason: "fixture", confines },
  });
  return {
    workerRestartPending: false,
    platform,
    enabled: requestedSandbox,
    available: platform === "darwin" || platform === "linux" || platform === "win32",
    kind: platform === "win32" ? "partial" : "full",
    reason: "",
    confines,
    shellExecutionPlan: getHostShellExecutionPlanAuditProjection(plan),
    runtime: { available: active, kind: active ? (platform === "win32" ? "partial" : "full") : "none", reason: "" },
    shell: plan.mode === "asrt"
      ? { state: "on", setting: requestedSandbox, envForced: false, causes: [] }
      : requestedSandbox
        ? { state: "unavailable", setting: true, envForced: false, causes: ["shell-not-contained"] }
        : { state: "off", setting: false, envForced: false, causes: [] },
  };
}

describe("SandboxStatusBadge", () => {
  beforeEach(() => setLocale("ko"));
  it.each(["en", "ko"] as const)("shows an unavailable reason in %s without a dismiss control", (locale) => {
    const { container } = render(
      <I18nProvider locale={locale} setLocale={() => undefined}>
        <SandboxStatusBadge capability={capability()} />
      </I18nProvider>,
    );
    const badge = screen.getByTestId("sandbox-off-status");
    expect(badge).toHaveTextContent(locale === "en" ? /^Sandbox off$/ : /^샌드박스 꺼짐$/);
    expect(badge).toHaveAttribute("aria-description", expect.stringContaining(locale === "en" ? "isolation could not start" : "격리를 시작하지 못함"));
    expect(container.querySelector("button")).toBeNull();
  });

  it("reveals both scopes when keyboard focus reaches the badge", async () => {
    render(<SandboxStatusBadge capability={capability()} />);
    const badge = screen.getByRole("status");
    const user = userEvent.setup();
    await user.tab();
    expect(badge).toHaveFocus();
    const explanation = await screen.findByRole("tooltip");
    expect(explanation).toHaveTextContent("셸 샌드박스");
    expect(explanation).toHaveTextContent("익스텐션 격리");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(badge).toHaveFocus();
  });

  it.each(["en", "ko"] as const)("keeps one short developer warning visible in %s after a failed refresh", (locale) => {
    const snapshot = { ...capability({ platform: "win32" }), shellExecutionPlan: undefined, windowsDeveloperUnconfined: true as const };
    const row = (failed: boolean) => (
      <I18nProvider locale={locale} setLocale={() => undefined}>
        <SandboxStatusBadge capability={snapshot} statusQueryFailed={failed} />
      </I18nProvider>
    );
    const { rerender } = render(row(false));
    const warning = locale === "en" ? /Developer override active.*without OS isolation/u : /개발자 옵션 활성화.*OS 격리 없이/u;
    const label = locale === "en" ? "Developer override" : "개발자 옵션 활성화";
    const badge = screen.getByRole("status");
    expect(badge).toBeVisible();
    expect(badge.textContent).toBe(label);
    expect(badge).toHaveAccessibleDescription(warning);
    rerender(row(true));
    expect(screen.getByRole("status")).toBe(badge);
    expect(badge.textContent).toBe(label);
    expect(badge).toHaveAccessibleDescription(warning);
    expect(badge).toHaveAccessibleDescription(locale === "en" ? /could not be retrieved/u : /가져오지 못했습니다/u);
  });

  it("shows settings-off even though the platform can support isolation", () => {
    render(<SandboxStatusBadge capability={capability({ requestedSandbox: false })} />);
    expect(screen.getByTestId("sandbox-off-status")).toHaveAttribute("aria-description", expect.stringContaining("설정에서 비활성화됨"));
  });

  it("shows a failed macOS container alongside an active wrap", () => {
    render(<SandboxStatusBadge capability={{
      ...capability({ platform: "darwin", active: true }),
      containerShell: { state: "unavailable", reason: "shell-start-failed", egressProtocolCoverage: { dns: "unknown", rawIp: "unknown" } },
    }} />);
    expect(screen.getByRole("status")).toHaveTextContent(/^샌드박스 일부 제한$/);
    expect(screen.getByRole("status")).toHaveAccessibleDescription(expect.stringContaining("현재 셸 실행 경로에는 격리가 적용됩니다"));
  });

  it("shows missing Linux container tools as unavailable even with an active wrap", () => {
    render(<SandboxStatusBadge capability={{
      ...capability({ platform: "linux", active: true }),
      containerShell: { state: "unavailable", reason: "tools-missing", detail: ["slirp4netns"],
        egressProtocolCoverage: { dns: "unknown", rawIp: "unknown" } },
    }} />);
    expect(screen.getByRole("status")).toHaveTextContent(/^샌드박스 일부 제한$/);
    expect(screen.getByRole("status")).toHaveAccessibleDescription(expect.stringContaining("현재 셸 실행 경로에는 격리가 적용됩니다"));
  });

  it("explains why the host blocks shell runs", () => {
    render(<SandboxStatusBadge capability={capability({ platform: "win32", unconfinedShellDenied: true })} />);
    expect(screen.getByRole("status")).toHaveTextContent(/^샌드박스 차단$/);
    expect(screen.getByRole("status")).toHaveAccessibleDescription(expect.stringContaining("셸 명령이 차단되었습니다"));
  });

  it("shows unsupported platform status", () => {
    render(<SandboxStatusBadge capability={capability({ platform: "freebsd", requestedSandbox: false })} />);
    expect(screen.getByTestId("sandbox-off-status")).toHaveAttribute("aria-description", expect.stringContaining("지원하지 않는 플랫폼"));
  });

  it("does not mistake a partial runtime for shell isolation", () => {
    render(<SandboxStatusBadge capability={capability({ platform: "win32", active: true })} />);
    expect(screen.getByTestId("sandbox-off-status")).toHaveAttribute("aria-description", expect.stringContaining("셸 격리 사용 불가"));
  });

  it.each(["darwin", "linux"] as const)("hides only when the host shell plan is sandboxed on %s", (platform) => {
    render(<SandboxStatusBadge capability={capability({ platform, active: true })} />);
    expect(screen.queryByTestId("sandbox-off-status")).toBeNull();
  });

  it("lets the boot-sealed active plan override a pending settings-off change", () => {
    const active = { ...capability({ active: true }), enabled: false };
    render(<SandboxStatusBadge capability={active} />);
    expect(screen.queryByTestId("sandbox-off-status")).toBeNull();
  });

  it("does not infer shell state from a legacy runtime snapshot without a plan", () => {
    const legacy = { ...capability({ active: true }), enabled: false, shellExecutionPlan: undefined };
    render(<SandboxStatusBadge capability={legacy} />);
    expect(screen.queryByTestId("sandbox-off-status")).toBeNull();
  });

  it("uses the host fallback reason even if platform potential is unavailable", () => {
    const disabled = { ...capability({ requestedSandbox: false }), available: false };
    render(<SandboxStatusBadge capability={disabled} />);
    expect(screen.getByTestId("sandbox-off-status")).toHaveAttribute("aria-description", expect.stringContaining("설정에서 비활성화됨"));
  });

  it.each(["en", "ko"] as const)("shows failed status queries as unknown in %s and offers recovery", (locale) => {
    const onRetry = vi.fn();
    render(<I18nProvider locale={locale} setLocale={() => undefined}>
      <SandboxStatusBadge capability={capability({ active: true })} statusQueryFailed onRetry={onRetry} />
    </I18nProvider>);
    expect(screen.getByTestId("sandbox-status-query-failed")).toHaveTextContent(locale === "en" ? "Sandbox unknown" : "샌드박스 상태 미확인");
    expect(screen.queryByTestId("sandbox-off-status")).toBeNull();
    fireEvent.click(screen.getByRole("button"));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

describe("SandboxStatusBadge — extension backend", () => {
  beforeEach(() => setLocale("en"));
  function withExtensionPlan(readiness: SandboxWindowsExtensionPlan["readiness"], requested = true): SandboxCapabilityInfo {
    const selectedBackend = readiness === "ready" ? "mxc" : readiness === "fallback" ? "srt-win" : "none";
    const extensionPlan: SandboxWindowsExtensionPlan = {
      requestedBackend: requested ? "mxc" : "none", selectedBackend, readiness,
      reason: readiness === "off" ? "not-requested" : readiness === "ready" ? "ready" : readiness === "checking" ? "checking"
        : readiness === "rejected" ? "ancestor-already-admitted" : "native-validation-required",
      fallbackVersion: selectedBackend === "srt-win" ? "0.0.80" : null, uiPolicy: "ui-enabled",
      egressIdentity: selectedBackend === "mxc" ? "kernel-channel" : "shared", proxyOwnerVerified: false,
      hostLoopback: "bidirectional", inboundProtection: "host-firewall",
      egressProtocolCoverage: { dns: selectedBackend === "mxc" ? "host-resolver" : "unknown", rawIp: "unknown" },
      ancestorAccess: "query-enumerate-only", ancestorNameExposure: true,
    };
    // The shell route is contained while the extension plan varies.
    return {
      ...capability({ active: true }),
      windowsSubstrate: {
      mxc: { state: "available" }, windowsBuild: "10.0.26300", srtWinReady: selectedBackend === "srt-win", shells: "mxc",
        extensions: selectedBackend, extensionPlan, shellEgressIdentity: "kernel-channel", extensionEgressIdentity: extensionPlan.egressIdentity,
      },
    };
  }


  it.each(["en", "ko"] as const)("shows one short composer badge with both details for each combination in %s", (locale) => {
    const labels = locale === "en" ? {
      off: "Sandbox off", checking: "Sandbox checking", on: "Sandbox on", unknown: "Sandbox unknown",
      limited: "Sandbox limited", blocked: "Sandbox blocked", shellOn: "Shell sandbox on",
    } : {
      off: "샌드박스 꺼짐", checking: "샌드박스 확인 중", on: "샌드박스 켜짐", unknown: "샌드박스 상태 미확인",
      limited: "샌드박스 일부 제한", blocked: "샌드박스 차단", shellOn: "셸 샌드박스 켜짐",
    };
    const extensionLabels = {
      off: labels.limited, ready: null, checking: labels.checking, rejected: labels.limited,
      fallback: labels.limited, unavailable: labels.limited,
    };
    const shellCases = [
      { label: "off", snapshot: capability({ requestedSandbox: false }) },
      { label: "off", snapshot: capability() },
      { label: "blocked", snapshot: capability({ platform: "win32", unconfinedShellDenied: true }) },
      { label: "checking", snapshot: capability({ platform: "win32", active: true }) },
      { label: "on", snapshot: capability({ active: true }) },
      { label: "limited", snapshot: { ...capability({ active: true }), containerShell: { state: "unavailable", reason: "tools-missing",
        egressProtocolCoverage: { dns: "unknown", rawIp: "unknown" } } } },
      { label: "unknown", snapshot: { ...capability(), shellExecutionPlan: undefined } },
      { label: "off", snapshot: { ...capability(), containerShell: { state: "unavailable", reason: "tools-missing",
        egressProtocolCoverage: { dns: "unknown", rawIp: "unknown" } } } },
    ] as const;
    for (const { label, snapshot } of shellCases) {
      for (const readiness of [undefined, "off", "ready", "checking", "rejected", "fallback", "unavailable"] as const) {
        const substrate = withExtensionPlan(readiness ?? "off", readiness !== "off").windowsSubstrate;
        assert(substrate);
        const extensionPlan = readiness === undefined ? undefined : substrate.extensionPlan;
        for (const statusQueryFailed of [false, true]) {
          const { unmount } = render(
            <I18nProvider locale={locale} setLocale={() => undefined}>
              <SandboxStatusBadge
                showAllStates
                capability={{ ...snapshot, windowsSubstrate: { ...substrate, extensionPlan,
                  mxc: { state: label === "checking" ? "checking" : "available" } } }}
                statusQueryFailed={statusQueryFailed}
              />
            </I18nProvider>,
          );
          const badge = screen.getByRole("status");
          const text = badge.textContent?.trim() ?? "";
          const extensionLabel = readiness === undefined ? null : extensionLabels[readiness];
          const expected = statusQueryFailed ? labels.unknown
            : label === "on" || label === "unknown" ? extensionLabel ?? (label === "on" && readiness === undefined ? labels.shellOn : labels[label])
            : labels[label];
          expect(text).toBe(expected);
          expect(text.length).toBeLessThanOrEqual(locale === "ko" ? 12 : 20);
          expect(badge.querySelector(".truncate")).toHaveTextContent(text);
          const details = badge.getAttribute("aria-description");
          expect(details).toMatch(locale === "ko" ? "셸 샌드박스" : /shell sandbox/i);
          expect(details).toMatch(locale === "ko" ? "익스텐션 격리" : /extension isolation/i);
          expect(badge).toHaveAccessibleDescription(details ?? "");
          unmount();
        }
      }
    }
  });

  it.each([
    ["checking", "Sandbox checking", "sandboxStatus.extensionsChecking"],
    ["rejected", "Sandbox limited", "sandboxStatus.extensionsRejected"],
    ["fallback", "Sandbox limited", "sandboxStatus.extensionsFallback"],
    ["unavailable", "Sandbox limited", "sandboxStatus.extensionsUnavailable"],
  ] as const)("warns about a requested %s extension plan while shells are healthy", (readiness, label, key) => {
    render(<SandboxStatusBadge capability={withExtensionPlan(readiness)} />);
    expect(screen.queryByTestId("sandbox-off-status")).toBeNull();
    const badge = screen.getByRole("status");
    expect(badge.textContent).toBe(label);
    expect(badge).toHaveAttribute("aria-description", expect.stringContaining(t(key)));
  });

  it("shows nothing for a ready container selection or unrequested extension confinement", () => {
    const { rerender, container } = render(<SandboxStatusBadge capability={withExtensionPlan("ready")} />);
    expect(container.firstChild).toBeNull();
    rerender(<SandboxStatusBadge capability={withExtensionPlan("off", false)} />);
    expect(container.firstChild).toBeNull();
  });


  it.each(["darwin", "linux"] as const)("reports worker isolation in the same badge on %s", (platform) => {
    const active = capability({ platform, active: true });
    const { rerender } = render(<SandboxStatusBadge showAllStates capability={{
      ...active, workerRuntime: { available: true, kind: "full", reason: "" },
      ...(platform === "darwin" ? { extensionHolderReadiness: "ready" as const } : {}),
    }} />);
    expect(screen.getByRole("status")).toHaveTextContent(/^Sandbox on$/);
    expect(screen.getByRole("status")).toHaveAccessibleDescription(expect.stringContaining("Extension isolation is active."));
    rerender(<SandboxStatusBadge showAllStates capability={{
      ...active, workerRuntime: { available: false, kind: "none", reason: "" }, workerRestartPending: true,
      ...(platform === "darwin" ? { extensionHolderReadiness: "off" as const } : {}),
    }} />);
    expect(screen.getByRole("status")).toHaveTextContent(/^Sandbox limited$/);
    expect(screen.getByRole("status")).toHaveAccessibleDescription(expect.stringContaining("Restart to apply"));
  });

  it("warns when the macOS extension holder is unavailable even with a ready generic sandbox", () => {
    const active = capability({ platform: "darwin", active: true });
    const snapshot: SandboxCapabilityInfo = {
      ...active,
      workerRuntime: { available: true, kind: "full", reason: "active" },
      extensionHolderReadiness: "unavailable",
    };
    const { rerender } = render(<SandboxStatusBadge showAllStates capability={snapshot} />);
    const badge = screen.getByRole("status");
    expect(badge).toHaveTextContent(/^Sandbox limited$/);
    expect(badge).toHaveAccessibleDescription(/Extension isolation is unavailable/);
    expect(badge).not.toHaveAccessibleDescription(/Extension isolation is active/);
    rerender(<SandboxStatusBadge capability={snapshot} />);
    expect(screen.getByRole("status")).toBeVisible();
  });

  it("claims only shell isolation when the extension runtime reports partial capability", () => {
    render(<SandboxStatusBadge showAllStates capability={{
      ...capability({ active: true }), workerRuntime: { available: true, kind: "partial", reason: "" },
    }} />);
    expect(screen.getByRole("status")).toHaveTextContent(/^Shell sandbox on$/);
    expect(screen.getByRole("status")).toHaveAccessibleDescription(expect.stringContaining("partial extension isolation"));
  });

  it("shows nothing without a Windows substrate", () => {
    const { container } = render(<SandboxStatusBadge capability={{ ...capability({ active: true }), windowsSubstrate: null }} />);
    expect(container.firstChild).toBeNull();
  });
});

describe("SandboxStatusBadge — Windows MXC check settling after boot", () => {
  beforeEach(() => setLocale("ko"));
  const substrate = (mxc: "checking" | "available") => ({
      mxc: { state: mxc }, windowsBuild: "10.0.26300", srtWinReady: false,
    shells: mxc === "available" ? "mxc" : "approved-host", extensions: "none",
    shellEgressIdentity: mxc === "available" ? "kernel-channel" : "shared", extensionEgressIdentity: "shared",
  }) as NonNullable<SandboxCapabilityInfo["windowsSubstrate"]>;
  // What main serves while the PowerShell start probe runs: the interim (approved-host) plan.
  const checking: SandboxCapabilityInfo = { ...capability({ platform: "win32", active: true }), windowsSubstrate: substrate("checking") };
  // What main serves once the probe settled: shells run in MXC containers.
  const settled: SandboxCapabilityInfo = {
    ...checking,
    windowsSubstrate: substrate("available"),
    shellExecutionPlan: getHostShellExecutionPlanAuditProjection(buildHostShellExecutionPlan({
      platform: "win32",
      requestedSandbox: true,
      activeCapability: { kind: "asrt", platform: "win32", confidence: "verified", reason: "MXC fixture", confines: { filesystem: true, process: true, network: true } },
      shellSubstrate: "mxc",
    })),
  };

  function LiveBadge({ permission }: { permission: Parameters<typeof useSandboxCapability>[0] }) {
    const { capability: live, statusQueryFailed } = useSandboxCapability(permission);
    return <SandboxStatusBadge capability={live} statusQueryFailed={statusQueryFailed} />;
  }

  it("shows the check as in progress rather than as the sandbox being off", () => {
    expect(checking.shellExecutionPlan?.fallbackReason).toBe("active-sandbox-not-shell-contained");
    render(<SandboxStatusBadge capability={checking} />);
    expect(screen.queryByTestId("sandbox-off-status")).toBeNull();
    const badge = screen.getByTestId("sandbox-checking-status");
    expect(badge.textContent).toBe("샌드박스 확인 중");
    expect(badge).toHaveAccessibleDescription(expect.stringContaining("권한과 승인 절차"));
  });

  it("still reports a settled unavailable result as off", () => {
    const unavailable: SandboxCapabilityInfo = {
      ...checking,
      windowsSubstrate: { ...substrate("checking"), mxc: { state: "unavailable", reason: "unverified-session" } },
    };
    render(<SandboxStatusBadge capability={unavailable} />);
    expect(screen.queryByTestId("sandbox-checking-status")).toBeNull();
    expect(screen.getByTestId("sandbox-off-status")).toHaveAttribute("aria-description", expect.stringContaining("셸 격리 사용 불가"));
  });

  it("clears the chip when main reports the settle, without a reload", async () => {
    let notify: (() => void) | undefined;
    const permission = {
      sandboxCapability: vi.fn().mockResolvedValueOnce(checking).mockResolvedValue(settled),
      onSandboxCapabilityChanged: vi.fn((cb: () => void) => { notify = cb; return () => { notify = undefined; }; }),
    };
    render(<LiveBadge permission={permission} />);
    await waitFor(() => expect(screen.getByTestId("sandbox-checking-status")).toBeInTheDocument());

    await act(async () => { notify?.(); });

    await waitFor(() => expect(screen.queryByTestId("sandbox-checking-status")).toBeNull());
    expect(screen.queryByTestId("sandbox-off-status")).toBeNull();
    expect(permission.sandboxCapability).toHaveBeenCalledTimes(2);
  });
});
