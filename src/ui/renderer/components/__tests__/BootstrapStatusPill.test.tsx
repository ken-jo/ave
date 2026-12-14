// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { TooltipProvider } from "../../../../components/ui/tooltip.js";
import { BootstrapStatusPill } from "../BootstrapStatusPill.js";
import type { AppBootstrapStatus } from "../../../../shared/bootstrap-status.js";
import { translate } from "../../../../i18n/translate.js";

describe("BootstrapStatusPill", () => {
  afterEach(() => cleanup());

  it("renders nothing before the host reports anything", () => {
    renderPill(null);
    expect(screen.queryByTestId("bootstrap-status-pill")).toBeNull();
  });

  it("renders nothing for a clean completion — the launch most users get", () => {
    renderPill({ phase: "complete", installed: ["meeting", "local-indexer"], failed: [] });
    expect(screen.queryByTestId("bootstrap-status-pill")).toBeNull();
  });

  it("reports the install in progress with nothing to click", () => {
    renderPill({ phase: "start" });
    const pill = screen.getByTestId("bootstrap-status-pill");
    expect(pill.textContent).toContain("익스텐션 설치 중");
    expect(pill.getAttribute("title")).toContain("매니지드 익스텐션 설치 중");
    expect(pill.getAttribute("aria-disabled")).toBe("true");
  });

  it("keeps the in-progress pill hoverable and focusable so its tooltip still opens", () => {
    const onRetry = vi.fn();
    renderPill({ phase: "start" }, { onRetry });
    const pill = screen.getByTestId("bootstrap-status-pill");

    // A native `disabled` button takes `pointer-events: none` from the button base and leaves the tab order, so neither
    // pointer nor keyboard could reach what the pill only says in its tooltip.
    expect((pill as HTMLButtonElement).disabled).toBe(false);

    fireEvent.focus(pill);
    expect(screen.getByRole("tooltip").textContent).toContain("매니지드 익스텐션 설치 중");

    pill.click();
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("announces which plugin failed instead of leaving it in the hover text", () => {
    renderPill({
      phase: "complete",
      installed: [],
      failed: [{ id: "meeting", error: "tarball 404" }],
    });

    const label = screen.getByTestId("bootstrap-status-pill").getAttribute("aria-label");
    expect(label).toContain("익스텐션 부트스트랩 다시 시도");
    expect(label).toContain("meeting");
    expect(label).toContain("tarball 404");
  });

  it("announces why the bootstrap was skipped instead of leaving it in the hover text", () => {
    renderPill({
      phase: "complete",
      installed: [],
      failed: [],
      skipped: { reason: "e2e-isolated" },
    });

    const label = screen.getByTestId("bootstrap-status-pill").getAttribute("aria-label");
    expect(label).toContain("알림 닫기");
    expect(label).toContain("격리된 테스트 모드");
  });

  it("translates the skip code into its own sentence, with no marketplace claim on the isolated skip", () => {
    // The old surface interpolated one English reason string into one Korean sentence that began "마켓플레이스 부트스트랩 건너뜀" — so an
    // E2E-isolated run, which has nothing to do with the marketplace, was reported as one.
    renderPill({
      phase: "complete",
      installed: [],
      failed: [],
      skipped: { reason: "e2e-isolated" },
    });

    const title = screen.getByTestId("bootstrap-status-pill").getAttribute("title") ?? "";
    expect(title).toContain("격리된 테스트 모드");
    expect(title).not.toContain("마켓플레이스");
  });

  it("retries the bootstrap when the error pill is clicked", () => {
    const onRetry = vi.fn();
    renderPill({ phase: "error", message: "registry unreachable" }, { onRetry });

    const pill = screen.getByTestId("bootstrap-status-pill");
    expect(pill.textContent).toContain("부트스트랩 실패");
    expect(pill.getAttribute("title")).toContain("registry unreachable");

    pill.click();
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("leads a file held for review to Settings > Permissions instead of a retry that fails again", () => {
    const onRetry = vi.fn();
    const onOpenPermissions = vi.fn();
    renderPill({ phase: "error", message: "state.json of source ave is waiting for review", reason: "pending-review" }, { onRetry, onOpenPermissions });

    const pill = screen.getByTestId("bootstrap-status-pill");
    expect(pill.textContent).toContain("검토 필요");
    const title = pill.getAttribute("title") ?? "";
    expect(title).toContain("설정 > 권한 > Ave 폴더의 내용 검토");
    expect(title).not.toContain("state.json");
    expect(pill.getAttribute("aria-label")).toBe(title);

    pill.click();
    expect(onOpenPermissions).toHaveBeenCalledWith();
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("leads extensions that need approval to start unisolated to the OS sandbox setting, not a silent retry", () => {
    const onRetry = vi.fn();
    const onOpenPermissions = vi.fn();
    const error = "Extension start needs approval: it would run without OS isolation (no-backend; extension-start-consent-required)";
    const consentRequired = { cause: "no-backend", platform: "win32" } as const;
    renderPill({ phase: "complete", installed: [], failed: [
      { id: "meeting", error, consentRequired }, { id: "local-indexer", error, consentRequired },
    ] }, { onRetry, onOpenPermissions });

    const pill = screen.getByTestId("bootstrap-status-pill");
    expect(pill.textContent).toContain("격리 필요");
    expect(pill.getAttribute("title")).toBe(translate("ko", "bootstrapStatusPill.consentRequiredNoBackendWindows", {
      names: "meeting, local-indexer", tabPermissions: translate("ko", "settingsContent.tabPermissions"),
    }));

    pill.click();
    expect(onOpenPermissions).toHaveBeenCalledWith("permissions-os-sandbox");
    expect(onRetry).not.toHaveBeenCalled();
  });

  it.for([
    [{ cause: "no-backend", platform: "darwin" }, "bootstrapStatusPill.consentRequiredNoBackendMac"],
    [{ cause: "no-backend", platform: "linux" }, "bootstrapStatusPill.consentRequiredNoBackendLinux"],
    [{ cause: "readiness-deadline", platform: "win32" }, "bootstrapStatusPill.consentRequiredReadinessDeadline"],
  ] as const)("names the fix for %o and leads to the OS sandbox setting", ([consentRequired, key]) => {
    const onOpenPermissions = vi.fn();
    renderPill({ phase: "complete", installed: [], failed: [{ id: "meeting", error: "refused", consentRequired }] }, { onOpenPermissions });
    const pill = screen.getByTestId("bootstrap-status-pill");
    expect(pill.getAttribute("title")).toBe(translate("ko", key, { names: "meeting", tabPermissions: translate("ko", "settingsContent.tabPermissions") }));
    pill.click();
    expect(onOpenPermissions).toHaveBeenCalledWith("permissions-os-sandbox");
    cleanup();
  });

  it("leads an install refused because the folder's privacy is unverified to the home review, not the sandbox setting", () => {
    const onOpenPermissions = vi.fn();
    renderPill({ phase: "complete", installed: [], failed: [
      { id: "meeting", error: "refused", consentRequired: { cause: "home-privacy-unverified", platform: "win32" } },
      { id: "notes", error: "refused", consentRequired: { cause: "home-privacy-unverified", platform: "win32" } },
    ] }, { onOpenPermissions });
    const pill = screen.getByTestId("bootstrap-status-pill");
    expect(pill.getAttribute("title")).toBe(translate("ko", "bootstrapStatusPill.consentRequiredHomePrivacy", {
      names: "meeting, notes", tabPermissions: translate("ko", "settingsContent.tabPermissions"), homeTrustTitle: translate("ko", "permissionsTab.homeTrustTitle"),
    }));
    pill.click();
    expect(onOpenPermissions).toHaveBeenCalledWith();
  });
  it("does not give one cause's reason to failures with different causes, and still leads to the home review", () => {
    const onOpenPermissions = vi.fn();
    renderPill({ phase: "complete", installed: [], failed: [
      { id: "meeting", error: "refused", consentRequired: { cause: "no-backend", platform: "win32" } },
      { id: "notes", error: "refused", consentRequired: { cause: "home-privacy-unverified", platform: "win32" } },
    ] }, { onOpenPermissions });
    const pill = screen.getByTestId("bootstrap-status-pill");
    expect(pill.getAttribute("title")).toBe(translate("ko", "bootstrapStatusPill.consentRequiredMixed", {
      names: "meeting, notes", tabPermissions: translate("ko", "settingsContent.tabPermissions"), homeTrustTitle: translate("ko", "permissionsTab.homeTrustTitle"),
    }));
    pill.click();
    expect(onOpenPermissions).toHaveBeenCalledWith();
  });


  it("retries the bootstrap when a plugin failed to install, and names it on hover", () => {
    const onRetry = vi.fn();
    renderPill(
      { phase: "complete", installed: [], failed: [{ id: "meeting", error: "tarball 404" }] },
      { onRetry },
    );

    const pill = screen.getByTestId("bootstrap-status-pill");
    expect(pill.textContent).toContain("익스텐션 설치 실패");
    expect(pill.getAttribute("title")).toContain("meeting");
    expect(pill.getAttribute("title")).toContain("tarball 404");

    pill.click();
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("counts the failures instead of listing them when more than one failed", () => {
    renderPill({
      phase: "complete",
      installed: [],
      failed: [{ id: "meeting", error: "a" }, { id: "local-indexer", error: "b" }],
    });

    expect(screen.getByTestId("bootstrap-status-pill").getAttribute("title")).toContain(
      "2개 익스텐션 설치 실패",
    );
  });

  it("dismisses a failure report from the control beside the pill", () => {
    const onDismiss = vi.fn();
    const onRetry = vi.fn();
    renderPill({ phase: "error", message: "registry unreachable" }, { onDismiss, onRetry });

    screen.getByTestId("bootstrap-status-dismiss").click();
    expect(onDismiss).toHaveBeenCalledOnce();
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("dismisses the skipped-bootstrap report from the pill itself", () => {
    const onDismiss = vi.fn();
    renderPill(
      { phase: "complete", installed: [], failed: [], skipped: { reason: "e2e-isolated" } },
      { onDismiss },
    );

    const pill = screen.getByTestId("bootstrap-status-pill");
    expect(pill.textContent).toContain("부트스트랩 건너뜀");
    expect(pill.getAttribute("title")).toContain("격리된 테스트 모드");
    // Nothing to retry — a skip is a decision, not a failure.
    expect(screen.queryByTestId("bootstrap-status-dismiss")).toBeNull();

    pill.click();
    expect(onDismiss).toHaveBeenCalledOnce();
  });
});

function renderPill(
  status: AppBootstrapStatus | null,
  handlers: { onDismiss?: () => void; onRetry?: () => void; onOpenPermissions?: () => void } = {},
) {
  return render(
    <TooltipProvider>
      <BootstrapStatusPill
        status={status}
        onDismiss={handlers.onDismiss ?? vi.fn()}
        onRetry={handlers.onRetry ?? vi.fn()}
        onOpenPermissions={handlers.onOpenPermissions ?? vi.fn()}
      />
    </TooltipProvider>,
  );
}
