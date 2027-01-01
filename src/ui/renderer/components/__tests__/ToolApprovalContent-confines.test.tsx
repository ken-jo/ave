// @vitest-environment jsdom

/** PR2 finding b; ToolApprovalContent confines honesty. The always-visible security-isolation summary must reflect per-dimension confines. Before the fix, the confines-BLIND `isWeakSandbox` printed a blanket "OS 격리 활성" for ANY verified non-none the sandbox runtime; so a write/shell tool on Windows (partial sandbox, process not confined)
 * wrongly read as fully isolated. Now a non-full confinement renders the partial-isolation qualifier with the per-dimension breakdown. Display-only; the relaxation control (sandboxRelaxesCategory) is untouched. Locale is pinned to Korean for renderer tests (vitest-ambient-intl.ts), so the assertions match the Korean catalog. */
import "../../../../../test/renderer/setup.js";
import { render, screen } from "@testing-library/react";
import { TerminalObservationCommands } from "../TerminalObservationContent.js";
import { commandRouteLabel } from "../../../../shared/shell-execution-environment.js";
import { t } from "../../../../i18n/runtime.js";
import { buildHostShellExecutionPlan, getHostShellExecutionPlanAuditProjection } from "../../../../permissions/host-shell-execution-plan.js";
import { afterEach, describe, it, expect } from "vitest";
import { getLocale, setLocale } from "../../../../i18n/runtime.js";
import { renderApproval } from "./support/render-approval.js";
import type { ApprovalRequest } from "../../types.js";

const BACKEND_NAMES = /seatbelt|bubblewrap|bwrap|process-container|\bmxc\b|\bsrt\b|\basrt\b|landlock/i;

function makeRequest(
  sandboxCapability: ApprovalRequest["sandboxCapability"],
): ApprovalRequest {
  return {
    id: "req-1",
    category: "tool",
    toolName: "powershell",
    toolCategory: "shell",
    args: { command: "Get-ChildItem" },
    reason: "test",
    source: "builtin",
    createdAt: Date.now(),
    requireExplicit: false,
    sandboxCapability,
  };
}

function renderSandboxSummary(req: ApprovalRequest) {
  const { container } = renderApproval(req, () => undefined);
  return {
    container,
    summary: container.querySelector<HTMLElement>(
      '[data-testid="tool-approval-sandbox"], [data-testid="tool-approval-execution-plan"]',
    ),
  };
}

describe("ToolApprovalContent sandbox confines label", () => {
  const originalLocale = getLocale();
  afterEach(() => setLocale(originalLocale));

  describe.each(["en", "ko"] as const)("%s card route labels", (locale) => {
    const backends = [
      { backend: "seatbelt", platform: "darwin" }, { backend: "bubblewrap", platform: "linux" },
      { backend: "process-container", platform: "win32" },
    ] as const;
    const variants = [
      { name: "exact", request: { kind: "tool" } },
      { name: "shell", request: { shellRule: {
        dialect: "bash", projectCwd: "/work", projectRoot: "/work", denyRule: null, denyAllowed: false,
        exactRule: null, sessionAllowed: false, persistentAllowed: false,
      } } },
      { name: "one-shot", request: { requireExplicit: true, allowedChoices: ["allow-once", "deny-once"] } },
      { name: "path-grant", request: { kind: "out-of-allowed-dir", outOfAllowedDir: {
        candidatePath: "/work/sub", suggestedParent: "/work", currentAllowed: [], adjacencyWarnings: [],
      } } },
    ] as const;
    it.each(variants.flatMap(variant => backends.map(entry => ({ variant, ...entry }))))(
      "$variant.name shows $backend only in the tooltip", ({ variant, backend, platform }) => {
        setLocale(locale);
        const commandRoute = { kind: "contained", backend } as const;
        const executionPlan = getHostShellExecutionPlanAuditProjection(buildHostShellExecutionPlan({
          platform, requestedSandbox: true,
          activeCapability: { kind: "os-sandbox", confidence: "verified", platform, reason: "fixture",
            confines: { filesystem: true, process: true, network: true } },
        }));
        const { container, summary } = renderSandboxSummary({ ...makeRequest(undefined), ...variant.request, executionPlan, commandRoute });
        expect(screen.getByTestId("approval-decision-bar")).toHaveAttribute("data-approval-variant", variant.name);
        expect(summary?.textContent).toBe(commandRouteLabel(commandRoute, t));
        expect(summary).toHaveAttribute("title", t("commandRoute.backend", { backend }));
        expect(container.textContent).not.toMatch(BACKEND_NAMES);
      },
    );

    it("keeps backend names out of the network card", () => {
      setLocale(locale);
      const { container, summary } = renderSandboxSummary({
        ...makeRequest(undefined), kind: "egress-host", toolCategory: "network",
        egressHost: { host: "example.test", port: 443, rule: null, network: "public", scopes: ["once", "session"] },
      });
      expect(screen.getByTestId("approval-decision-bar")).toHaveAttribute("data-approval-variant", "network");
      expect(summary).toBeNull();
      expect(container.textContent).not.toMatch(BACKEND_NAMES);
    });
  });

  it.each([
    [{}, { kind: "contained", backend: "seatbelt" }],
    [{ executionMode: "host" }, { kind: "host", reason: "explicit-host" }],
    [{ requestedSandbox: false }, { kind: "host", reason: "sandbox-off" }],
    [{ requestedSandbox: false, unconfinedShellDenied: true }, { kind: "not-run", reason: "denied" }],
  ] as const)("shows the same card and block route for %j", (options, expected) => {
    const projection = getHostShellExecutionPlanAuditProjection(buildHostShellExecutionPlan({
      platform: "darwin", requestedSandbox: true,
      activeCapability: { platform: "darwin", kind: "os-sandbox", confidence: "verified", reason: "fixture",
        confines: { filesystem: true, process: true, network: true } },
      ...options,
    }));
    expect(projection.route).toEqual(expected);
    const { container } = renderSandboxSummary({ ...makeRequest(undefined), executionPlan: projection, commandRoute: projection.route });
    render(<TerminalObservationCommands observation={{ sessionId: "session", error: undefined, commands: [{
      id: "command", toolUseId: "tool", turnId: "turn", kind: "shell", cwd: "/workspace", command: "pwd",
      route: projection.route, startedAt: 0, finishedAt: 1, durationMs: 1, status: "completed", exitCode: null,
      outputTail: "", outputTruncated: false, outputAvailability: "streaming", decisions: [],
      sandbox: { mode: projection.route.kind === "contained" ? "isolated" : "unconfined", detail: "" },
    }] }} />);
    const line = commandRouteLabel(projection.route, t);
    const cardRoute = container.querySelector('[data-testid="tool-approval-execution-plan"]');
    const blockRoute = screen.getByText(line, { selector: "span" });
    expect(cardRoute?.textContent).toBe(line);
    expect(blockRoute).toBeInTheDocument();
    if (projection.route.kind === "contained") {
      expect(line).toBe("에이전트 (격리)");
      for (const element of [cardRoute, blockRoute]) expect(element).toHaveAttribute("title", "격리 백엔드: seatbelt");
    }
  });

  it("uses the issued guest route on a directory card", () => {
    const commandRoute = { kind: "disposable", authority: "workload-broker" } as const;
    const executionPlan = getHostShellExecutionPlanAuditProjection(buildHostShellExecutionPlan({
      platform: "darwin", requestedSandbox: false, executionMode: "host",
      activeCapability: { kind: "none", platform: "darwin", confidence: "verified", reason: "fixture" },
    }));
    const { container, summary } = renderSandboxSummary({
      ...makeRequest({
        kind: "disposable-container", confidence: "verified", platform: "linux", reason: "fixture",
        confines: { filesystem: true, process: true, network: false },
      }),
      executionPlan, commandRoute,
      kind: "out-of-allowed-dir",
      outOfAllowedDir: { candidatePath: "/work/sub", suggestedParent: "/work", currentAllowed: [], adjacencyWarnings: [] },
    });
    expect(summary?.textContent).toBe(commandRouteLabel(commandRoute, t));
    expect(container.querySelector('[data-testid="tool-approval-shell-environment"], [data-testid="tool-approval-host-execution"]')).toBeNull();
  });


  it("shows the partial breakdown for a win32 partial the sandbox runtime (process not confined)", () => {
    const { summary } = renderSandboxSummary(
      makeRequest({
        kind: "os-sandbox",
        confidence: "verified",
        platform: "win32",
        reason: "sandbox fs+network partial",
        confines: { filesystem: true, process: false, network: true },
      }),
    );
    expect(summary).toBeTruthy();
    // Said in words from the three marks: what is blocked and what is left open.
    expect(summary?.textContent).toContain("OS 격리 부분적");
    expect(summary?.textContent).toContain("막힌 것: 네트워크, 파일.");
    expect(summary?.textContent).toContain("막히지 않은 것: 다른 프로그램 실행.");
    expect(summary?.textContent).not.toMatch(/net:|fs:|proc:/);
    // It must NOT print the blanket "OS 격리 활성" full-isolation label.
    expect(summary?.textContent).not.toContain("OS 격리 활성");
  });

  it("never says a part is blocked when the host says anything but exactly that", () => {
    const { summary } = renderSandboxSummary(
      makeRequest({
        kind: "os-sandbox", confidence: "verified", platform: "win32", reason: "mixed",
        confines: { filesystem: "partial" as unknown as boolean, process: false, network: true },
      }),
    );
    expect(summary?.textContent).toContain("막힌 것: 네트워크, 파일: 일부만.");
    expect(summary?.textContent).toContain("막히지 않은 것: 다른 프로그램 실행.");
  });

  it("shows full-isolation active for a mac/linux full-confine the sandbox runtime", () => {
    const { summary } = renderSandboxSummary(
      makeRequest({
        kind: "os-sandbox",
        confidence: "verified",
        platform: "darwin",
        reason: "Seatbelt full",
        confines: { filesystem: true, process: true, network: true },
      }),
    );
    expect(summary?.textContent).toContain("OS 격리 활성");
    expect(summary?.textContent).not.toContain("OS 격리 부분적");
  });

  it("shows no-isolation for a kind:none capability", () => {
    const { summary } = renderSandboxSummary(
      makeRequest({
        kind: "none",
        confidence: "verified",
        platform: "win32",
        reason: "gate off",
      }),
    );
    expect(summary?.textContent).toContain("격리되지 않고 내 계정 권한으로");
  });
  it.each(["read_file", "list_files", "grep_files"])("a built-in %s card carries no OS isolation row; a write card keeps it", (toolName) => {
    const inProcess = { kind: "none", confidence: "verified", platform: "win32", reason: "in-process builtin tool" } as const;
    const read = renderSandboxSummary({ ...makeRequest(inProcess), toolName, toolCategory: "read", args: { path: "D:\\work\\README.md" } });
    expect(read.summary).toBeNull();
    expect(screen.getByTestId("approval-decision-bar")).toBeInTheDocument();
    read.container.remove();
    const write = renderSandboxSummary({ ...makeRequest(inProcess), toolName: "write_file", toolCategory: "write", args: { path: "D:\\work\\a.txt", content: "x" } });
    expect(write.summary?.textContent).toContain("격리되지 않고 내 계정 권한으로");
  });
  it.each([
    ["ko", "격리됨"], ["en", "Isolated"],
  ] as const)("names an isolated MCP server in %s whatever the extension capability says", (locale, label) => {
    setLocale(locale);
    const none = { kind: "none", confidence: "verified", platform: "win32", reason: "extension isolation is on" } as const;
    const proxyOnly = { kind: "os-sandbox", confidence: "verified", platform: "win32", reason: "extension isolation is off",
      confines: { filesystem: false, process: false, network: false } } as const;
    for (const capability of [none, proxyOnly, undefined]) {
      const mcp = { ...makeRequest(capability), source: "mcp", toolName: "mcp_notes_save", toolCategory: "write" } as const;
      const isolated = renderSandboxSummary({ ...mcp, mcpServerIsolated: true });
      expect(isolated.summary?.querySelector("dd")?.textContent ?? isolated.summary?.textContent).toBe(label);
      isolated.container.remove();
    }
    const open = renderSandboxSummary({ ...makeRequest(none), source: "mcp", toolName: "mcp_notes_save", toolCategory: "write" });
    expect(open.summary?.textContent).toContain(t("toolApprovalDialog.sandboxNoneNeutral"));
  });
  it("uses the safe host execution plan instead of a contradictory process capability", () => {
    const request = makeRequest({
      kind: "os-sandbox",
      confidence: "verified",
      platform: "win32",
      reason: "process-wide capability must not override the sealed shell plan",
      confines: { filesystem: true, process: true, network: true },
    });
    // The host gate rejects structural lookalikes before IPC. This confirms the renderer still derives its row
    // only from the safe projection and displays none of the extra host-only fields if such a value reaches it.
    request.executionPlan = {
      version: "host-shell-execution-plan/v4",
      identity: "host-shell-execution-plan/v4:win32:active-sandbox-not-shell-contained",
      platform: "win32",
      requestedSandbox: true,
      executionRequest: "default",
      mode: "plain",
      sandboxed: false,
      fallbackReason: "active-sandbox-not-shell-contained",
      requiresExplicitUserApproval: true,
      capability: {
        kind: "none",
        confidence: "verified",
        platform: "win32",
        confines: { filesystem: false, process: false, network: false },
      },
      binding: "HOST-ONLY-binding",
      command: "HOST-ONLY-command",
      cwd: "HOST-ONLY-cwd",
      reason: "HOST-ONLY-reason",
    } as unknown as NonNullable<ApprovalRequest["executionPlan"]>;

    const { container, summary } = renderSandboxSummary(request);
    expect(summary).toHaveAttribute("data-testid", "tool-approval-execution-plan");
    expect(summary?.textContent).toContain("격리되지 않고 내 계정 권한으로");
    expect(summary?.textContent).toContain("한 번만 허용");
    expect(container.querySelector('[data-testid="tool-approval-sandbox"]')).toBeNull();
    expect(summary?.textContent).not.toContain("HOST-ONLY-binding");
    expect(summary?.textContent).not.toContain("HOST-ONLY-command");
    expect(summary?.textContent).not.toContain("HOST-ONLY-cwd");
    expect(summary?.textContent).not.toContain("HOST-ONLY-reason");
  });

  it("shows one-shot approval for a generic requested-unavailable plan without exposing its reason", () => {
    const request = makeRequest({
      kind: "none",
      confidence: "verified",
      platform: "linux",
      reason: "process capability must not override the sealed shell plan",
    });
    request.executionPlan = {
      version: "host-shell-execution-plan/v4",
      identity: "host-shell-execution-plan/v4:linux:requested-sandbox-unavailable",
      platform: "linux",
      requestedSandbox: true,
      executionRequest: "default",
      mode: "plain",
      sandboxed: false,
      fallbackReason: "requested-sandbox-unavailable",
      requiresExplicitUserApproval: true,
      capability: {
        kind: "none",
        confidence: "verified",
        platform: "linux",
        confines: { filesystem: false, process: false, network: false },
      },
      reason: "HOST-ONLY-requested-unavailable-reason",
    } as unknown as NonNullable<ApprovalRequest["executionPlan"]>;

    const { summary } = renderSandboxSummary(request);
    expect(summary).toHaveAttribute("data-testid", "tool-approval-execution-plan");
    expect(summary?.textContent).toContain("격리되지 않고 내 계정 권한으로");
    expect(summary?.textContent).toContain("한 번만 허용");
    expect(summary?.textContent).not.toContain("HOST-ONLY-requested-unavailable-reason");
  });
  it("falls back to full-active label when confines is absent (legacy)", () => {
    // A verified non-none the sandbox runtime with no declared confines keeps the old all-or-nothing label; preserving existing fixtures.
    const { summary } = renderSandboxSummary(
      makeRequest({
        kind: "os-sandbox",
        confidence: "verified",
        platform: "linux",
        reason: "legacy",
      }),
    );
    expect(summary?.textContent).toContain("OS 격리 활성");
  });
});
