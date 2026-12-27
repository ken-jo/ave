// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { TooltipProvider } from "../../../../components/ui/tooltip.js";
import { useTranslation } from "../../../../i18n/react.js";
import { translate } from "../../../../i18n/translate.js";
import type { AppBootstrapStatus } from "../../../../shared/bootstrap-status.js";
import { bootstrapStatusItem, type BootstrapStatusProps } from "../bootstrap-status-item.js";
import { ToolbarStatusIndicator } from "../ToolbarStatusIndicator.js";

const RAW = 'uv binary not found: /opt/uv\n"npm run postinstall" first';
const CONSENT_ERROR = "Extension start needs approval: it would run without OS isolation (no-backend; extension-start-consent-required)";
const tabPermissions = translate("ko", "settingsContent.tabPermissions");
const homeTrustTitle = translate("ko", "permissionsTab.homeTrustTitle");

describe("bootstrapStatusItem in the status indicator", () => {
  afterEach(() => cleanup());

  it("shows nothing before the host reports, or after a clean completion", () => {
    renderStatus(null);
    expect(screen.queryByTestId("toolbar-status-indicator")).toBeNull();
    cleanup();
    renderStatus({ phase: "complete", installed: ["meeting"], failed: [] });
    expect(screen.queryByTestId("toolbar-status-indicator")).toBeNull();
  });

  it("explains an install in progress without offering an action", async () => {
    const { open, handlers } = renderStatus({ phase: "start" });
    expect(screen.getByTestId("toolbar-status-indicator")).toHaveTextContent("익스텐션 설치 중");
    const popover = await open();
    expect(popover).toHaveTextContent("익스텐션을 설치하고 있습니다.");
    expect(popover.querySelectorAll("button")).toHaveLength(0);
    expect(handlers.onRetry).not.toHaveBeenCalled();
  });

  it("says that Ave could not check the drive in time when that is why every install failed", async () => {
    const late = { error: RAW, reason: "check-timeout" as const };
    const { user, open, handlers } = renderStatus({ phase: "complete", installed: [], failed: [{ id: "meeting", ...late }, { id: "local-indexer", ...late }] });
    const popover = await open();
    expect(popover).toHaveTextContent("Ave가 드라이브를 제시간에 확인하지 못해 meeting, local-indexer 익스텐션을 설치하지 못했습니다.");
    await user.click(screen.getByTestId("bootstrap-status-retry"));
    expect(handlers.onRetry).toHaveBeenCalledOnce();
    cleanup();
    renderStatus({ phase: "complete", installed: [], failed: [{ id: "meeting", ...late }, { id: "local-indexer", error: RAW }] });
    expect(screen.getByTestId("toolbar-status-indicator")).toHaveAccessibleName("익스텐션 설치 실패: 익스텐션 2개를 설치하지 못했습니다.");
  });

  it("explains one failure first, retries only on request, and keeps the raw error behind details", async () => {
    const { user, open, handlers } = renderStatus({ phase: "complete", installed: [], failed: [{ id: "local-indexer", error: RAW }] });
    const pill = screen.getByTestId("toolbar-status-indicator");
    expect(pill).toHaveTextContent("익스텐션 설치 실패");
    expect(pill).toHaveAccessibleName("익스텐션 설치 실패: local-indexer 익스텐션을 설치하지 못했습니다.");
    expect(pill.outerHTML).not.toContain("postinstall");
    const popover = await open();
    expect(handlers.onRetry).not.toHaveBeenCalled();
    expect(popover).toHaveAccessibleName("앱 상태");
    expect(popover.textContent).not.toContain("postinstall");

    const details = screen.getByTestId("toolbar-status-details");
    expect(details).toHaveAttribute("aria-expanded", "false");
    await user.click(details);
    expect(details).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("toolbar-status-detail").textContent).toBe(RAW);

    await user.click(screen.getByTestId("bootstrap-status-retry"));
    await waitFor(() => expect(handlers.onRetry).toHaveBeenCalledOnce());
    expect(screen.queryByTestId("toolbar-status-indicator-popover")).toBeNull();
  });

  it("counts several failures and lists every error in full behind details", async () => {
    const long = "x".repeat(400);
    const { user, open } = renderStatus({ phase: "complete", installed: ["a"], failed: [{ id: "meeting", error: long }, { id: "notes", error: "tarball 404" }] });
    expect(await open()).toHaveTextContent("익스텐션 2개를 설치하지 못했습니다.");
    await user.click(screen.getByTestId("toolbar-status-details"));
    expect(screen.getByTestId("toolbar-status-detail").textContent).toBe(`meeting: ${long}\n\nnotes: tarball 404`);
  });

  it("reports a bootstrap that could not start, with its message behind details", async () => {
    const { user, open, handlers } = renderStatus({ phase: "error", message: "registry unreachable" });
    expect(screen.getByTestId("toolbar-status-indicator")).toHaveTextContent("익스텐션 설치 실패");
    const popover = await open();
    expect(popover).toHaveTextContent("익스텐션 설치를 시작하지 못했습니다.");
    expect(popover).not.toHaveTextContent("registry unreachable");
    await user.click(screen.getByTestId("bootstrap-status-retry"));
    await waitFor(() => expect(handlers.onRetry).toHaveBeenCalledOnce());
  });

  it("leads a file held for review to its review instead of a retry that fails again", async () => {
    const { user, open, handlers } = renderStatus({ phase: "error", message: "state.json of source ave is waiting for review", reason: "pending-review" });
    expect(screen.getByTestId("toolbar-status-indicator")).toHaveTextContent("검토 필요");
    await open();
    expect(screen.queryByTestId("bootstrap-status-retry")).toBeNull();
    await user.click(screen.getByTestId("toolbar-status-details"));
    expect(screen.getByTestId("toolbar-status-detail")).toHaveTextContent(`설정 > ${tabPermissions} > ${homeTrustTitle}`);
    expect(screen.getByTestId("toolbar-status-detail")).not.toHaveTextContent("state.json");
    await user.click(screen.getByTestId("bootstrap-status-open-permissions"));
    await waitFor(() => expect(handlers.onOpenPermissions).toHaveBeenCalledWith());
  });

  it.for([
    [[{ cause: "no-backend", platform: "win32" }], "consentRequiredNoBackendWindows", "permissions-os-sandbox"],
    [[{ cause: "no-backend", platform: "darwin" }], "consentRequiredNoBackendMac", "permissions-os-sandbox"],
    [[{ cause: "no-backend", platform: "linux" }], "consentRequiredNoBackendLinux", "permissions-os-sandbox"],
    [[{ cause: "readiness-deadline", platform: "win32" }], "consentRequiredReadinessDeadline", "permissions-os-sandbox"],
    [[{ cause: "home-privacy-unverified", platform: "win32" }, { cause: "home-privacy-unverified", platform: "win32" }], "consentRequiredHomePrivacy", undefined],
    // Different causes: neither cause's reason is given, and the home review still leads.
    [[{ cause: "no-backend", platform: "win32" }, { cause: "home-privacy-unverified", platform: "win32" }], "consentRequiredMixed", undefined],
  ] as const)("names the fix for %o and leads to its setting", async ([causes, key, section]) => {
    const failed = causes.map((consentRequired, index) => ({ id: index === 0 ? "meeting" : "notes", error: CONSENT_ERROR, consentRequired }));
    const names = failed.map((item) => item.id).join(", ");
    const { user, open, handlers } = renderStatus({ phase: "complete", installed: [], failed });
    expect(screen.getByTestId("toolbar-status-indicator")).toHaveTextContent("격리 필요");
    expect(await open()).toHaveTextContent(translate("ko", "bootstrapStatusPill.consentRequired", { names }));
    expect(screen.queryByTestId("bootstrap-status-retry")).toBeNull();
    await user.click(screen.getByTestId("toolbar-status-details"));
    expect(screen.getByTestId("toolbar-status-detail").textContent).toBe(translate("ko", `bootstrapStatusPill.${key}`, { names, tabPermissions, homeTrustTitle }));
    await user.click(screen.getByTestId("bootstrap-status-open-permissions"));
    await waitFor(() => expect(handlers.onOpenPermissions).toHaveBeenCalledWith(...(section ? [section] : [])));
  });

  it("offers a retry when only some failures need isolation", async () => {
    const { open } = renderStatus({ phase: "complete", installed: [], failed: [
      { id: "meeting", error: CONSENT_ERROR, consentRequired: { cause: "no-backend", platform: "win32" } }, { id: "notes", error: "tarball 404" },
    ] });
    await open();
    expect(screen.getByTestId("bootstrap-status-retry")).toBeVisible();
  });

  it("gives a skipped bootstrap its own sentence, which can only be closed", async () => {
    const { user, open, handlers } = renderStatus({ phase: "complete", installed: [], failed: [], skipped: { reason: "e2e-isolated" } });
    expect(await open()).toHaveTextContent(translate("ko", "bootstrapStatusPill.skippedE2eIsolated"));
    expect(screen.queryByTestId("toolbar-status-details")).toBeNull();
    await user.click(screen.getByRole("button", { name: "이 알림 지우기" }));
    await waitFor(() => expect(handlers.onDismiss).toHaveBeenCalledOnce());
  });
});

function Status(props: BootstrapStatusProps) {
  const { t } = useTranslation();
  const item = bootstrapStatusItem(t, props);
  return <TooltipProvider><ToolbarStatusIndicator items={item ? [item] : []} /></TooltipProvider>;
}

function renderStatus(status: AppBootstrapStatus | null) {
  const user = userEvent.setup();
  const handlers = { onDismiss: vi.fn(), onRetry: vi.fn(), onOpenPermissions: vi.fn() };
  render(<Status status={status} {...handlers} />);
  const open = async () => {
    await user.click(screen.getByTestId("toolbar-status-indicator"));
    return screen.findByTestId("toolbar-status-indicator-popover");
  };
  return { user, handlers, open };
}
