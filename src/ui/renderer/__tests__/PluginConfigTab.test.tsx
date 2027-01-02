import "../../../../test/renderer/setup.js";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, waitFor, fireEvent, within } from "@testing-library/react";
import { t } from "../../../i18n/runtime.js";
import { PluginConfigTab } from "../tabs/PluginConfigTab.js";
import { PluginConfigSchemaForm } from "../tabs/PluginConfigSchemaForm.js";
import { takeUpdateReview } from "../tabs/git-marketplace/update-review-request.js";
import { makePluginCard } from "./support/plugin-card.js";
import type { PluginCardSummary } from "../types.js";

const mockCards = vi.fn(async () => [
  makePluginCard({}),
]);
const mockGet = vi.fn(async () => ({ ok: true as const, sourceToken: "installed" as const, schema: null, config: { apiKey: "abc" } }));
const mockSet = vi.fn(async () => ({
  ok: false as const,
  error: "unauthorized-frame",
  message: "권한이 없는 프레임입니다.",
}));
const mockUninstall = vi.fn(async () => ({
  ok: false as const,
  error: "unauthorized-frame",
  message: "제거 권한이 없습니다.",
}));
/** The git marketplace a Doctor repair goes through. `bind(name)` makes the catalog list that plugin as installed from
 * `ave` at 1.0.0; without it the plugin has no bound source. */
const market = {
  listCatalog: vi.fn(),
  listSources: vi.fn(),
  planInstall: vi.fn(),
  executeInstall: vi.fn(),
};

function bind(name: string): void {
  market.listCatalog.mockResolvedValue({
    ok: true as const,
    value: {
      entries: [{
        key: { sourceId: "ave", kind: "plugin", name },
        sourceOrigin: "official",
        sourceLabel: "Ave",
        displayName: name,
        description: "",
        keywords: [],
        state: { state: "installed", version: "1.0.0" },
        required: false,
        runsCode: true,
      }],
      counts: {},
      sourceCount: 1,
      syncedAt: null,
    },
  });
}

function expectRepairPlanned(name: string): void {
  expect(market.planInstall).toHaveBeenCalledWith({ sourceId: "ave", kind: "plugin", name, version: "1.0.0" });
  expect(market.executeInstall).toHaveBeenCalledWith("plan-1");
}

/** The renderer API a test installs; the tab always reads its plugin cards here, so the shared card mock is the default. */
function setRendererApi(value: Record<string, unknown>): void {
  Object.defineProperty(window, "aveApi", {
    value: { listPluginCards: mockCards, ...value },
    writable: true,
    configurable: true,
  });
}

/** Replace the card mock and keep the rest of the renderer API the test installed. */
function stubPluginCards(cards: unknown): void {
  setRendererApi({ ...(window.aveApi as unknown as Record<string, unknown>), listPluginCards: cards });
}

beforeEach(() => {
  market.listCatalog.mockReset();
  market.listSources.mockReset();
  market.planInstall.mockReset();
  market.executeInstall.mockReset();
  market.listCatalog.mockResolvedValue({
    ok: true as const,
    value: { entries: [], counts: {}, sourceCount: 1, syncedAt: null },
  });
  market.listSources.mockResolvedValue({ ok: true as const, value: [] });
  market.planInstall.mockResolvedValue({ ok: true as const, value: { planId: "plan-1" } });
  market.executeInstall.mockResolvedValue({
    ok: true as const,
    value: {
      key: { sourceId: "ave", kind: "plugin", name: "meeting" },
      version: "1.0.0",
      action: { action: "replace", direction: "reinstall", from: "1.0.0" },
      rungs: [],
      connectionWarning: null,
    },
  });
  setRendererApi({ gitMarketplace: market });
  Object.defineProperty(window, "ave", {
    value: {
      pluginConfig: {
        get: mockGet,
        set: mockSet,
      },
    },
    writable: true,
    configurable: true,
  });
  Object.defineProperty(window, "aveHost", {
    value: {
      takePluginMarketplaceApi: () => ({
        uninstallMarketplacePlugin: mockUninstall,
      }),
    },
    writable: true,
    configurable: true,
  });
});

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  Object.defineProperty(window, "ave", {
    value: undefined,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(window, "aveHost", {
    value: undefined,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(window, "aveApi", {
    value: undefined,
    writable: true,
    configurable: true,
  });
});

describe("PluginConfigTab", () => {
  it.each(["Macintosh", "X11; Linux x86_64"])("skips the Doctor capability query on %s", (platform) => {
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(platform);
    const sandboxCapability = vi.fn(async () => ({}));
    Object.assign(window.ave, { permission: { sandboxCapability } });

    render(<PluginConfigTab />);

    expect(sandboxCapability).not.toHaveBeenCalled();
  });

  it("shows the Windows home permissions Doctor entry even when no plugins are installed", async () => {
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue("Windows NT 10.0");
    stubPluginCards(vi.fn(async () => []));
    const path = "C:\\Users\\example\\.ave";
    const explicitSid = "S-1-5-21-1000";
    const inheritedSid = "S-1-5-21-1001";
    const permission = {
      sandboxCapability: vi.fn(async () => ({
        platform: "win32",
        homePrivacyError: {
          path,
          category: "extra-principals",
          extraPrincipals: [{ sid: explicitSid, account: "EXAMPLE\\Readers", explicit: true }, { sid: inheritedSid }],
        },
      })),
    };
    Object.assign(window.ave, { permission });

    render(<PluginConfigTab />);

    const entry = await screen.findByTestId("ave-home-permissions-unverified");
    expect(entry).toHaveTextContent(path);
    expect(entry).toHaveTextContent("EXAMPLE\\Readers");
    expect(entry).toHaveTextContent(inheritedSid);
    expect(entry).toHaveTextContent(/다시 시작/);
    const command = entry.querySelector("pre")?.textContent;
    expect(command).toBe([
      `icacls "${path}" /inheritance:r /grant:r "%USERNAME%:(OI)(CI)F"`,
      `icacls "${path}" /remove *${explicitSid}`,
    ].join("\r\n"));
  });

  it("shows uninstall failure instead of success when IPC returns ok=false", async () => {
    render(<PluginConfigTab />);

    await waitFor(() => {
      expect(mockCards).toHaveBeenCalledOnce();
      expect(mockGet).toHaveBeenCalledWith("meeting");
    });

    fireEvent.click(screen.getByRole("button", { name: "제거" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/로컬 데이터/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "제거" }));

    await waitFor(() => {
      expect(mockUninstall).toHaveBeenCalledWith("meeting");
      expect(screen.getByText("제거 권한이 없습니다.")).toBeInTheDocument();
    });

    expect(screen.queryByText("Meeting 제거 완료")).toBeNull();
  });

  it("shows save failure instead of success when IPC returns ok=false", async () => {
    render(<PluginConfigTab />);

    await waitFor(() => {
      expect(mockCards).toHaveBeenCalledOnce();
      expect(mockGet).toHaveBeenCalledWith("meeting");
      expect(screen.getByRole("button", { name: "저장" })).toBeEnabled();
    });

    fireEvent.click(screen.getByRole("button", { name: "저장" }));

    await waitFor(() => {
      expect(mockSet).toHaveBeenCalledOnce();
      expect(screen.getByText("권한이 없는 프레임입니다.")).toBeInTheDocument();
    });

    expect(screen.queryByText("설정이 저장되었습니다.")).toBeNull();
  });

  it("surfaces contribution trust list failures instead of rendering empty success", async () => {
    const listPluginContributionTrust = vi.fn(async () => ({
      ok: false as const,
      error: "plugin-bundle-lifecycle-unavailable",
    }));
    setRendererApi({ listPluginContributionTrust });

    render(<PluginConfigTab />);

    expect(
      await screen.findByTestId("plugin-config:contribution-trust-error:meeting"),
    ).toHaveTextContent("번들 기능 신뢰 상태를 변경하지 못했습니다");
    expect(listPluginContributionTrust).toHaveBeenCalledWith("meeting");
  });

  it("approves a bundled component bound to the reviewed generation, and says so when the package changed since", async () => {
    const row = {
      kind: "mcpServer" as const, pluginId: "meeting", pluginVersion: "1.0.0", generationId: "a".repeat(64),
      localId: "notes", fingerprint: "b".repeat(64), approvalDigest: "c".repeat(64), status: "approval_required" as const,
    };
    const listPluginContributionTrust = vi.fn(async () => ({ ok: true as const, rows: [row] }));
    const setPluginContributionTrust = vi.fn(async () => ({ ok: false as const, error: "contribution-trust-review-stale", message: "meeting:notes changed since it was reviewed" }));
    setRendererApi({ listPluginContributionTrust, setPluginContributionTrust });

    render(<PluginConfigTab />);
    const trust = await screen.findByTestId("plugin-config:contribution-trust:meeting");
    fireEvent.click(within(trust).getByRole("button", { name: "사용" }));

    await waitFor(() => expect(setPluginContributionTrust).toHaveBeenCalledWith({
      pluginId: "meeting", localId: "notes", kind: "mcpServer", approved: true,
      generationId: "a".repeat(64), approvalDigest: "c".repeat(64),
    }));
    // The review is stale: say what happened, and show what is installed now.
    expect(await screen.findByText("검토한 뒤 이 패키지가 바뀌었습니다. 다시 검토하세요.")).toBeInTheDocument();
    expect(screen.queryByText("meeting:notes changed since it was reviewed")).toBeNull();
    await waitFor(() => expect(listPluginContributionTrust).toHaveBeenCalledTimes(2));
  });

  it("says on the row of a hook in use that its program is missing and what it refuses", async () => {
    const row = {
      kind: "hook" as const, pluginId: "meeting", pluginVersion: "2.0.0", generationId: "a".repeat(64),
      localId: "check-commands", fingerprint: "b".repeat(64), approvalDigest: "c".repeat(64), status: "approved" as const,
      runs: [{ event: "pre", runs: "node hooks/check.mjs", missing: { program: "node", guard: true } }],
    };
    setRendererApi({ listPluginContributionTrust: vi.fn(async () => ({ ok: true as const, rows: [row] })) });
    render(<PluginConfigTab />);
    expect(await screen.findByTestId("hook-program-missing")).toHaveTextContent("node 실행 파일을 사용할 수 없어 이 훅이 검사하는 요청을 막습니다.");
  });

  it("names a changed hook, says which version changed it and what it runs, and lets the person use it or not", async () => {
    const row = {
      kind: "hook" as const, pluginId: "meeting", pluginVersion: "2.0.0", generationId: "a".repeat(64),
      localId: "check-commands", fingerprint: "b".repeat(64), approvalDigest: "c".repeat(64), status: "approval_required" as const,
      changedSince: "1.0.0", runs: [{ event: "pre", matcher: "bash", runs: "node hooks/check.mjs" }],
    };
    const setPluginContributionTrust = vi.fn(async () => ({ ok: true as const }));
    setRendererApi({ listPluginContributionTrust: vi.fn(async () => ({ ok: true as const, rows: [row] })), setPluginContributionTrust });

    render(<PluginConfigTab />);
    const shown = await screen.findByTestId("contribution-row");
    expect(shown).toHaveTextContent("훅 · check-commands");
    expect(within(shown).getByTestId("contribution-changed")).toHaveTextContent("버전 1.0.0에서 확인한 내용이 버전 2.0.0에서 바뀌었습니다.");
    expect(shown).toHaveTextContent("도구 실행 전 (bash)");
    expect(shown).toHaveTextContent("node hooks/check.mjs");
    expect(shown.textContent).not.toMatch(/[a-f0-9]{12}/u);
    expect(within(shown).getByRole("button", { name: "사용" })).toBeEnabled();
    fireEvent.click(within(shown).getByRole("button", { name: "사용 안 함" }));
    await waitFor(() => expect(setPluginContributionTrust).toHaveBeenCalledWith({
      pluginId: "meeting", localId: "check-commands", kind: "hook", approved: false,
    }));
  });

  it("lists the components that wait for approval as soon as the extension is switched on", async () => {
    let active = false;
    const row = {
      kind: "hook" as const, pluginId: "meeting", pluginVersion: "2.0.0", generationId: "a".repeat(64),
      localId: "audit", fingerprint: "b".repeat(64), approvalDigest: "c".repeat(64), status: "approval_required" as const,
    };
    setRendererApi({
      listPluginCards: vi.fn(async () => [makePluginCard({ active, runtimeLoaded: active, loadStatus: active ? "loaded" : "disabled" })]),
      listPluginContributionTrust: vi.fn(async () => ({ ok: true as const, rows: active ? [row] : [] })),
      setPluginEnabled: vi.fn(async () => { active = true; return { ok: true as const }; }),
      listPluginUiExtensions: vi.fn(async () => []),
    });

    render(<PluginConfigTab />);
    fireEvent.click(await screen.findByTestId("plugin-config:enabled-toggle:meeting"));

    const trust = await screen.findByTestId("plugin-config:contribution-trust:meeting");
    expect(within(trust).getByRole("button", { name: "사용" })).toBeInTheDocument();
  });

  it("surfaces thrown contribution trust IPC failures", async () => {
    setRendererApi({
      listPluginContributionTrust: vi.fn(async () => {
        throw new Error("ipc unavailable");
      }),
    });

    render(<PluginConfigTab />);

    expect(
      await screen.findByTestId("plugin-config:contribution-trust-error:meeting"),
    ).toHaveTextContent("번들 기능 신뢰 상태를 변경하지 못했습니다");
  });

  it("surfaces a missing required contribution trust preload method", async () => {
    setRendererApi({});

    render(<PluginConfigTab />);

    expect(
      await screen.findByTestId("plugin-config:contribution-trust-error:meeting"),
    ).toHaveTextContent("번들 기능 신뢰 상태를 변경하지 못했습니다");
  });

  it("runs Doctor for a failed plugin and refreshes the plugin card", async () => {
    const broken = makePluginCard({
      id: "samplehub",
      name: "Sample Hub",
      description: "Agent orchestration",
      installAliases: ["ave-plugin-samplehub"],
      loadStatus: "failed" as const,
    });
    const repaired = {
      ...broken,
      loadStatus: "loaded" as const,
    };
    const cards = vi.fn()
      .mockResolvedValueOnce([broken])
      .mockResolvedValueOnce([repaired]);
    bind("samplehub");
    Object.defineProperty(window, "ave", {
      value: {
        pluginConfig: { get: mockGet, set: mockSet },
      },
      writable: true,
      configurable: true,
    });
    stubPluginCards(cards);
    Object.defineProperty(window, "aveHost", {
      value: {
        takePluginMarketplaceApi: () => ({
          uninstallMarketplacePlugin: mockUninstall,
        }),
      },
      writable: true,
      configurable: true,
    });

    render(<PluginConfigTab />);

    await waitFor(() => {
      expect(screen.getByTestId("plugin-config:doctor-panel:samplehub")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId("plugin-config:doctor:samplehub"));

    await waitFor(() => {
      expectRepairPlanned("samplehub");
      expect(cards).toHaveBeenCalledTimes(2);
      expect(screen.getByText("Sample Hub 복구 완료")).toBeInTheDocument();
    });
  });

  it.each(["failed", "missing"] as const)(
    "does not report repair success when the refreshed card is %s",
    async (refreshedState) => {
      const broken = makePluginCard({
        id: "samplehub",
        name: "Sample Hub",
        description: "Agent orchestration",
        installAliases: ["ave-plugin-samplehub"],
        loadStatus: "failed" as const,
      });
      const cards = vi.fn()
        .mockResolvedValueOnce([broken])
        .mockResolvedValueOnce(refreshedState === "failed" ? [broken] : []);
      bind("samplehub");
      Object.defineProperty(window, "ave", {
        value: {
          pluginConfig: { get: mockGet, set: mockSet },
        },
        writable: true,
        configurable: true,
      });
      stubPluginCards(cards);

      render(<PluginConfigTab />);

      await waitFor(() => {
        expect(screen.getByTestId("plugin-config:doctor-panel:samplehub")).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId("plugin-config:doctor:samplehub"));

      await waitFor(() => {
        expectRepairPlanned("samplehub");
        expect(cards).toHaveBeenCalledTimes(2);
        expect(
          screen.getByText("Sample Hub: 진단 완료 — 익스텐션을 아직 실행할 수 없습니다."),
        ).toBeInTheDocument();
      });
      expect(screen.queryByText("Sample Hub 복구 완료")).toBeNull();
      expect(screen.getByTestId("plugin-config:banner")).toHaveAttribute("data-severity", "warning");
    },
  );

  it("warns without planning an install when no source binds the failed plugin", async () => {
    const broken = makePluginCard({
      id: "samplehub",
      name: "Sample Hub",
      description: "Agent orchestration",
      loadStatus: "failed" as const,
    });
    const cards = vi.fn().mockResolvedValue([broken]);
    Object.defineProperty(window, "ave", {
      value: {
        pluginConfig: { get: mockGet, set: mockSet },
      },
      writable: true,
      configurable: true,
    });
    stubPluginCards(cards);

    render(<PluginConfigTab />);

    await waitFor(() => {
      expect(screen.getByTestId("plugin-config:doctor-panel:samplehub")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("plugin-config:doctor:samplehub"));

    await waitFor(() => {
      expect(
        screen.getByText(
          "Sample Hub: 이 익스텐션에 연결된 마켓플레이스 소스가 없어 재설치할 수 없습니다. 제거하거나 설정 → 마켓플레이스에서 다시 설치하세요.",
        ),
      ).toBeInTheDocument();
    });
    expect(market.listCatalog).toHaveBeenCalledWith({ kind: "plugin", installedOnly: true });
    expect(market.planInstall).not.toHaveBeenCalled();
    expect(cards).toHaveBeenCalledOnce();
    expect(screen.getByTestId("plugin-config:banner")).toHaveAttribute("data-severity", "warning");
  });

  it("keeps a card refresh failure instead of overwriting it with repair success", async () => {
    const broken = makePluginCard({
      id: "samplehub",
      name: "Sample Hub",
      description: "Agent orchestration",
      installAliases: ["ave-plugin-samplehub"],
      loadStatus: "failed" as const,
    });
    const cards = vi.fn()
      .mockResolvedValueOnce([broken])
      .mockRejectedValueOnce(new Error("card refresh failed"));
    bind("samplehub");
    Object.defineProperty(window, "ave", {
      value: {
        pluginConfig: { get: mockGet, set: mockSet },
      },
      writable: true,
      configurable: true,
    });
    stubPluginCards(cards);

    render(<PluginConfigTab />);

    await waitFor(() => {
      expect(screen.getByTestId("plugin-config:doctor-panel:samplehub")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("plugin-config:doctor:samplehub"));

    await waitFor(() => {
      expectRepairPlanned("samplehub");
      expect(cards).toHaveBeenCalledTimes(2);
      expect(screen.getByText("card refresh failed")).toBeInTheDocument();
    });
    expect(screen.queryByText("Sample Hub 복구 완료")).toBeNull();
    expect(
      screen.queryByText("Sample Hub: 진단 완료 — 익스텐션을 아직 실행할 수 없습니다."),
    ).toBeNull();
    expect(screen.getByTestId("plugin-config:banner")).toHaveAttribute("data-severity", "error");
  });

  it("reports a non-reinstallable diagnosis as repaired only after the refreshed runtime is loaded", async () => {
    const broken = makePluginCard({
      installAliases: ["ave-plugin-meeting"],
      installFailureKind: "incompatible-app-version" as const,
      loadStatus: "failed" as const,
    });
    const repaired = {
      ...broken,
      installFailureKind: undefined,
      loadStatus: "loaded" as const,
      runtimeLoaded: true,
    };
    const cards = vi.fn()
      .mockResolvedValueOnce([broken])
      .mockResolvedValueOnce([repaired]);
    Object.defineProperty(window, "ave", {
      value: {
        pluginConfig: { get: mockGet, set: mockSet },
      },
      writable: true,
      configurable: true,
    });
    stubPluginCards(cards);

    render(<PluginConfigTab />);

    await waitFor(() => {
      expect(screen.getByTestId("plugin-config:doctor-panel:meeting")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("plugin-config:doctor:meeting"));

    await waitFor(() => {
      expect(market.planInstall).not.toHaveBeenCalled();
      expect(cards).toHaveBeenCalledTimes(2);
      expect(screen.getByText("Meeting 복구 완료")).toBeInTheDocument();
      expect(screen.getByTestId("plugin-config:banner")).toHaveAttribute("data-severity", "success");
    });
    expect(
      screen.queryByText("Meeting: 진단 완료 — 익스텐션을 아직 실행할 수 없습니다."),
    ).toBeNull();
  });

  it.each([
    {
      kind: "process-entry-requires-pinned-artifact" as const,
      title: "고정되지 않은 익스텐션 설치",
      detail: /이 사본은 거부되었습니다\. 릴리스를 고정한 마켓플레이스에서 설치하세요\./,
      remedy: /설치된 이 사본은 거부되었습니다\..*익스텐션을 제거한 뒤 릴리스를 고정한 마켓플레이스에서 설치하세요\. 같은 소스에서 다시 설치해도/,
    },
    {
      kind: "process-entry-unconfined" as const,
      title: "Ave가 실행하지 않는 익스텐션",
      detail: /프로세스를 격리할 수 있는 OS 샌드박스가 필요합니다\.$/,
      remedy: /지원되는 격리 환경이나 Ave 익스텐션 런타임용 빌드를 사용하세요\./,
    },
  ])("shows a localized Doctor diagnosis for a process-entry extension refused as $kind", async ({ kind, title, detail, remedy }) => {
    const broken = makePluginCard({
      id: "process-kit",
      name: "Process Kit",
      description: "Process extension",
      loadStatus: "failed" as const,
      installFailureKind: kind,
      installFailureMessage: "English refusal from main.",
    });
    Object.defineProperty(window, "ave", {
      value: { pluginConfig: { get: mockGet, set: mockSet } },
      writable: true, configurable: true,
    });
    stubPluginCards(vi.fn().mockResolvedValue([broken]));
    render(<PluginConfigTab />);
    await waitFor(() => expect(screen.getByText(title)).toBeInTheDocument());
    expect(screen.getByText(detail)).toBeInTheDocument();
    expect(screen.getByText(remedy)).toBeInTheDocument();
    expect(screen.queryByText("English refusal from main.")).toBeNull();
  });

  it("shows an unresolved warning without reinstalling when the app is too old", async () => {
    const broken = makePluginCard({
      description: "Marketplace install failed: plugin requires Ave >= 999.0.0, current 0.5.0",
      installAliases: ["ave-plugin-meeting"],
      installFailureKind: "incompatible-app-version" as const,
      installFailureMessage: "plugin requires Ave >= 999.0.0, current 0.5.0",
      loadStatus: "failed" as const,
    });
    const cards = vi.fn().mockResolvedValue([broken]);
    Object.defineProperty(window, "ave", {
      value: {
        pluginConfig: { get: mockGet, set: mockSet },
      },
      writable: true,
      configurable: true,
    });
    stubPluginCards(cards);

    render(<PluginConfigTab />);

    await waitFor(() => {
      expect(screen.getByTestId("plugin-config:doctor-panel:meeting")).toBeInTheDocument();
    });
    expect(screen.getByText("앱 업데이트 필요")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("plugin-config:doctor:meeting"));

    await waitFor(() => {
      // NOT reinstall-fixable → no reinstall attempt, diagnostic only.
      expect(market.planInstall).not.toHaveBeenCalled();
      expect(cards).toHaveBeenCalledTimes(2);
      expect(
        screen.getByText("Meeting: 진단 완료 — 익스텐션을 아직 실행할 수 없습니다."),
      ).toBeInTheDocument();
      expect(screen.getByTestId("plugin-config:banner")).toHaveAttribute("data-severity", "warning");
    });
  });

  it("names a host protocol mismatch, and does not reinstall for it", async () => {
    const navigate = vi.fn();
    const broken = makePluginCard({
      description: "Plugin could not be loaded.",
      installAliases: ["ave-plugin-meeting"],
      installFailureKind: "incompatible-host-protocol" as const,
      installFailureMessage: "plugin 'meeting' speaks host protocol 1; this app serves 2",
      loadStatus: "failed" as const,
    });
    const cards = vi.fn().mockResolvedValue([broken]);
    bind("meeting");
    market.listCatalog.mockResolvedValue({ ok: true, value: {
      entries: [{
        key: { sourceId: "ave", kind: "plugin", name: "meeting" },
        sourceOrigin: "official", sourceLabel: "Ave", displayName: "Meeting", description: "", keywords: [],
        state: { state: "update", from: "1.0.0", to: "2.0.0" }, required: false, runsCode: true,
      }], counts: {}, sourceCount: 1, syncedAt: null,
    } });
    Object.defineProperty(window, "ave", {
      value: {
        pluginConfig: { get: mockGet, set: mockSet },
      },
      writable: true,
      configurable: true,
    });
    stubPluginCards(cards);

    render(<PluginConfigTab onNavigate={navigate} />);

    await waitFor(() => {
      expect(screen.getByTestId("plugin-config:doctor-panel:meeting")).toBeInTheDocument();
    });
    // Its own diagnosis, not "update the app": a newer app may have dropped the version rather than lacking it.
    expect(screen.getByText("다른 Ave 프로토콜용 익스텐션")).toBeInTheDocument();
    expect(screen.queryByText("앱 업데이트 필요")).toBeNull();
    // One action, in the header: the compatible catalog version replaces Doctor.
    const update = await screen.findByTestId("plugin-config:protocol-update-button:meeting");
    expect(update).toHaveTextContent("2.0.0(으)로 업데이트");
    expect(screen.queryByTestId("plugin-config:doctor:meeting")).toBeNull();
    expect(screen.queryByTestId("plugin-config:doctor-migrate:meeting")).toBeNull();
    fireEvent.click(update);
    expect(navigate).toHaveBeenCalledWith("marketplace");
    expect(takeUpdateReview()).toEqual({ kind: "package", key: { sourceId: "ave", kind: "plugin", name: "meeting" } });
    expect(market.planInstall).not.toHaveBeenCalled();
  });

  it("keeps Doctor available for a protocol mismatch without a compatible catalog version", async () => {
    const cards = vi.fn().mockResolvedValue([makePluginCard({
      loadStatus: "failed",
      installFailureKind: "incompatible-host-protocol",
    })]);
    Object.defineProperty(window, "ave", {
      value: { pluginConfig: { get: mockGet, set: mockSet } },
      writable: true,
      configurable: true,
    });
    stubPluginCards(cards);

    render(<PluginConfigTab />);
    const doctor = await screen.findByTestId("plugin-config:doctor:meeting");
    expect(screen.getByTestId("plugin-config:doctor-panel:meeting")).toBeInTheDocument();
    expect(screen.queryByTestId("plugin-config:doctor-migrate:meeting")).toBeNull();
    const before = cards.mock.calls.length;
    fireEvent.click(doctor);
    await waitFor(() => expect(cards.mock.calls.length).toBeGreaterThan(before));
    expect(market.planInstall).not.toHaveBeenCalled();
  });

  it("opens the reviewed folder install in a development build", async () => {
    const navigate = vi.fn();
    Object.defineProperty(window, "ave", {
      value: {
        pluginConfig: { get: mockGet, set: mockSet },
        env: { isDev: true },
      },
      writable: true,
      configurable: true,
    });
    stubPluginCards(vi.fn().mockResolvedValue([makePluginCard({})]));

    render(<PluginConfigTab onNavigate={navigate} />);
    fireEvent.click(await screen.findByTestId("plugin-config:install-folder"));

    expect(navigate).toHaveBeenCalledWith("marketplace");
    expect(takeUpdateReview()).toEqual({ kind: "install-direct" });
    expect(screen.queryByTestId("plugin-config:install-unreviewed")).toBeNull();
  });

  it("shows the installed source repository when no compatible catalog version exists", async () => {
    bind("meeting");
    market.listSources.mockResolvedValue({ ok: true, value: [{
      id: "ave", label: "Plugin source", transport: "git", url: "https://example.invalid/plugins/meeting", path: null,
    }] });
    Object.defineProperty(window, "ave", {
      value: {
        pluginConfig: { get: mockGet, set: mockSet },
      },
      writable: true,
      configurable: true,
    });
    stubPluginCards(vi.fn().mockResolvedValue([makePluginCard({
      description: "Needs update",
      loadStatus: "failed",
      installFailureKind: "incompatible-host-protocol",
    })]));

    render(<PluginConfigTab />);
    expect(await screen.findByText("https://example.invalid/plugins/meeting")).toBeInTheDocument();
    expect(screen.getByText(/Plugin source에서 호환 버전 확인/)).toBeInTheDocument();
  });

  it("shows a sandbox ceiling diagnosis with update and remove actions without reinstalling", async () => {
    const broken = makePluginCard({
      description: "Plugin filesystem grant is outside approved directories.",
      installAliases: ["ave-plugin-meeting"],
      installFailureKind: "sandbox-grant-outside-ceiling" as const,
      installFailureMessage: "sandbox-grant-outside-ceiling",
      loadStatus: "failed" as const,
    });
    const cards = vi.fn().mockResolvedValue([broken]);
    Object.defineProperty(window, "ave", {
      value: {
        pluginConfig: { get: mockGet, set: mockSet },
      },
      writable: true,
      configurable: true,
    });
    stubPluginCards(cards);

    render(<PluginConfigTab />);

    await waitFor(() => {
      expect(screen.getByTestId("plugin-config:doctor-panel:meeting")).toBeInTheDocument();
    });
    expect(screen.getByText("파일 접근 범위 초과")).toBeInTheDocument();
    expect(screen.getByText(/요청 범위를 줄인 새 버전으로 업데이트하거나 제거하세요/)).toBeInTheDocument();
    expect(screen.getByTestId("plugin-config:remove:meeting")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("plugin-config:doctor:meeting"));
    await waitFor(() => {
      expect(cards).toHaveBeenCalledTimes(2);
      expect(market.planInstall).not.toHaveBeenCalled();
      expect(screen.getByTestId("plugin-config:banner")).toHaveAttribute("data-severity", "warning");
    });
  });

  it("auto-reinstalls when a failed load is a reinstall-fixable manifest schema error", async () => {
    const broken = makePluginCard({
      description: "Plugin manifest could not be loaded.",
      installAliases: ["ave-plugin-meeting"],
      installFailureKind: "manifest-validation-error" as const,
      installFailureMessage:
        "[manifest:meeting] schema validation failed (/tmp/plugin.json): / unknown property: 'startupTools'",
      loadStatus: "failed" as const,
    });
    const repaired = { ...broken, installFailureKind: undefined, installFailureMessage: undefined, loadStatus: "loaded" as const };
    const cards = vi.fn()
      .mockResolvedValueOnce([broken])
      .mockResolvedValueOnce([repaired]);
    bind("meeting");
    Object.defineProperty(window, "ave", {
      value: {
        pluginConfig: { get: mockGet, set: mockSet },
      },
      writable: true,
      configurable: true,
    });
    stubPluginCards(cards);

    render(<PluginConfigTab />);

    await waitFor(() => {
      expect(screen.getByTestId("plugin-config:doctor-panel:meeting")).toBeInTheDocument();
    });
    expect(screen.getByText("익스텐션 manifest 검증 실패")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("plugin-config:doctor:meeting"));

    await waitFor(() => {
      // Reinstall-fixable → Doctor puts the version on disk back from its source.
      expectRepairPlanned("meeting");
      expect(cards).toHaveBeenCalledTimes(2);
      expect(screen.getByText("Meeting 복구 완료")).toBeInTheDocument();
    });
  });

  it("falls back to the failure detail when auto-repair reinstall fails", async () => {
    const broken = makePluginCard({
      description: "Plugin manifest could not be loaded.",
      installAliases: ["ave-plugin-meeting"],
      installFailureKind: "manifest-validation-error" as const,
      installFailureMessage: "[manifest:meeting] schema validation failed",
      loadStatus: "failed" as const,
    });
    const cards = vi.fn().mockResolvedValue([broken]);
    bind("meeting");
    market.executeInstall.mockResolvedValue({
      ok: false as const,
      code: "NO_INSTALLABLE_ARTIFACT",
      message: "release asset missing: meeting-1.0.0.zip",
    });
    Object.defineProperty(window, "ave", {
      value: {
        pluginConfig: { get: mockGet, set: mockSet },
      },
      writable: true,
      configurable: true,
    });
    stubPluginCards(cards);

    render(<PluginConfigTab />);

    await waitFor(() => {
      expect(screen.getByTestId("plugin-config:doctor-panel:meeting")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId("plugin-config:doctor:meeting"));

    await waitFor(() => {
      expectRepairPlanned("meeting");
      // Graceful fallback: the reinstall failure is surfaced; Remove stays available.
      expect(screen.getByText("release asset missing: meeting-1.0.0.zip")).toBeInTheDocument();
    });
    expect(screen.queryByText("Meeting 복구 완료")).toBeNull();
  });

  it("shows manifest validation field details in the Doctor panel", async () => {
    const broken = makePluginCard({
      id: "samplemail",
      name: "Sample Mail",
      description: "Marketplace install failed",
      installAliases: ["ave-plugin-samplemail"],
      installFailureKind: "manifest-validation-error" as const,
      installFailureMessage:
        "[manifest:samplemail] schema validation failed (/tmp/plugin.json): / unknown property: 'startupTools' — the manifest contains a field that the current SDK schema no longer allows.",
      loadStatus: "failed" as const,
    });
    const cards = vi.fn().mockResolvedValue([broken]);
    Object.defineProperty(window, "ave", {
      value: {
        pluginConfig: { get: mockGet, set: mockSet },
      },
      writable: true,
      configurable: true,
    });
    stubPluginCards(cards);

    render(<PluginConfigTab />);

    await waitFor(() => {
      expect(screen.getByTestId("plugin-config:doctor-panel:samplemail")).toBeInTheDocument();
    });
    expect(screen.getByText("익스텐션 manifest 검증 실패")).toBeInTheDocument();
    expect(screen.getByText("상세 오류")).toBeInTheDocument();
    expect(screen.getByText(/unknown property: 'startupTools'/)).toBeInTheDocument();
  });

  it("opens uninstall from the Doctor panel even for a managed failed plugin", async () => {
    const broken = makePluginCard({
      id: "samplehub",
      name: "Sample Hub",
      description: "Agent orchestration",
      isManaged: true,
      installPolicy: "admin" as const,
      loadStatus: "failed" as const,
    });
    const cards = vi.fn(async () => [broken]);
    mockUninstall.mockResolvedValueOnce({ ok: true as const });
    Object.defineProperty(window, "ave", {
      value: {
        pluginConfig: { get: mockGet, set: mockSet },
      },
      writable: true,
      configurable: true,
    });
    stubPluginCards(cards);

    render(<PluginConfigTab />);

    await waitFor(() => {
      expect(screen.getByTestId("plugin-config:doctor-panel:samplehub")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId("plugin-config:remove:samplehub"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "제거" }));

    await waitFor(() => {
      expect(mockUninstall).toHaveBeenCalledWith("samplehub");
      expect(screen.getByText("Sample Hub 제거 완료")).toBeInTheDocument();
    });
  });

  it("refreshes the settings plugin list when an install result event arrives", async () => {
    const meeting = makePluginCard({});
    const sampleHub = makePluginCard({
      id: "samplehub",
      name: "Sample Hub",
      description: "Agent orchestration",
    });
    const cards = vi.fn()
      .mockResolvedValueOnce([meeting])
      .mockResolvedValueOnce([meeting, sampleHub]);
    let installResultHandler: ((payload: { slug: string; success: boolean; error?: string }) => void) | null = null;
    Object.defineProperty(window, "ave", {
      value: {
        pluginConfig: { get: mockGet, set: mockSet },
      },
      writable: true,
      configurable: true,
    });
    Object.defineProperty(window, "aveApi", {
      value: {
        onPluginInstallResult: vi.fn((handler: (payload: { slug: string; success: boolean; error?: string }) => void) => {
          installResultHandler = handler;
          return () => undefined;
        }),
        onPluginUninstallResult: vi.fn(() => () => undefined),
      },
      writable: true,
      configurable: true,
    });
    stubPluginCards(cards);

    render(<PluginConfigTab />);

    await waitFor(() => {
      expect(cards).toHaveBeenCalledTimes(1);
      expect(screen.getAllByText("Meeting").length).toBeGreaterThan(0);
    });
    expect(screen.queryByText("Sample Hub")).toBeNull();

    await act(async () => {
      installResultHandler?.({ slug: "samplehub", success: true });
    });

    await waitFor(() => {
      expect(cards).toHaveBeenCalledTimes(2);
      expect(screen.getAllByText("Sample Hub").length).toBeGreaterThan(0);
    });
  });

  it("refreshes rendered configSchema fields when an install result returns an updated plugin card", async () => {
    const meetingV1 = makePluginCard({
      version: "1.0.0",
      configSchema: {
        properties: {
          endpoint: { type: "string", title: "Endpoint" },
        },
      },
    });
    const meetingV2: PluginCardSummary = {
      ...meetingV1,
      version: "2.0.0",
      configSchema: {
        properties: {
          baseUrl: { type: "string", title: "Base URL" },
        },
      },
    };
    const cards = vi.fn()
      .mockResolvedValueOnce([meetingV1])
      .mockResolvedValueOnce([meetingV2]);
    let schema: PluginCardSummary["configSchema"] = meetingV1.configSchema;
    const get = vi.fn(async () => ({ ok: true as const, sourceToken: "installed" as const, schema: schema ?? null, config: {} }));
    let installResultHandler: ((payload: { slug: string; success: boolean; error?: string }) => void) | null = null;
    Object.defineProperty(window, "ave", {
      value: {
        pluginConfig: { get, set: mockSet },
      },
      writable: true,
      configurable: true,
    });
    Object.defineProperty(window, "aveApi", {
      value: {
        onPluginInstallResult: vi.fn((handler: (payload: { slug: string; success: boolean; error?: string }) => void) => {
          installResultHandler = handler;
          return () => undefined;
        }),
        onPluginUninstallResult: vi.fn(() => () => undefined),
      },
      writable: true,
      configurable: true,
    });
    stubPluginCards(cards);

    render(<PluginConfigTab />);

    await waitFor(() => {
      expect(cards).toHaveBeenCalledTimes(1);
      expect(screen.getByText("Endpoint")).toBeInTheDocument();
    });
    expect(screen.queryByText("Base URL")).toBeNull();

    await act(async () => {
      schema = meetingV2.configSchema;
      installResultHandler?.({ slug: "meeting", success: true });
    });

    await waitFor(() => {
      expect(cards).toHaveBeenCalledTimes(2);
      expect(screen.getByText("Base URL")).toBeInTheDocument();
    });
    expect(screen.queryByText("Endpoint")).toBeNull();
  });

  it("renders preparation progress details for a selected preparing plugin", async () => {
    const cards = vi.fn(async () => [
      makePluginCard({
        id: "samplehub",
        name: "Sample Hub",
        description: "Agent orchestration",
        loadStatus: "preparing" as const,
        preparationStatus: {
          phase: "installing-deps",
          message: "의존성 설치 중 (최초 1회)...",
          progressPct: 40,
          updatedAt: "2026-05-21T00:00:00.000Z",
        },
      }),
    ]);
    Object.defineProperty(window, "ave", {
      value: {
        pluginConfig: { get: mockGet, set: mockSet },
      },
      writable: true,
      configurable: true,
    });
    stubPluginCards(cards);

    render(<PluginConfigTab />);

    await waitFor(() => {
      expect(screen.getByText("연관 라이브러리 다운로드/설치")).toBeInTheDocument();
    });
    expect(screen.getAllByText("의존성 설치 중 (최초 1회)...").length).toBeGreaterThan(0);
    expect(screen.getByText("40%")).toBeInTheDocument();
    expect(screen.getByText("준비가 끝나면 익스텐션이 자동으로 로드됩니다.")).toBeInTheDocument();
  });

});

describe("PluginConfigTab — §9.2 Track B configSchema rendering", () => {
  it("localizes a required-secret refusal from the owning configuration writer", async () => {
    const set = vi.fn(async () => ({ ok: false as const, error: "plugin-config-secret-required", message: "Required secret must be stored before saving configuration." }));
    Object.defineProperty(window, "ave", { value: { pluginConfig: { get: mockGet, set } }, writable: true, configurable: true });
    stubPluginCards(mockCards);
    render(<PluginConfigTab />);
    await screen.findByDisplayValue("abc");
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    await waitFor(() => expect(screen.getByTestId("plugin-config:banner")).toHaveTextContent("필수 항목입니다."));
    expect(screen.queryByText("Required secret must be stored before saving configuration.")).not.toBeInTheDocument();
  });

  it("preserves numeric-looking text in the schema-less editor", async () => {
    Object.defineProperty(window, "ave", {
      value: { pluginConfig: { get: mockGet, set: mockSet } }, writable: true, configurable: true,
    });
    stubPluginCards(mockCards);
    render(<PluginConfigTab />);
    const value = await screen.findByDisplayValue("abc");
    fireEvent.change(value, { target: { value: "007" } });
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    await waitFor(() => expect(mockSet).toHaveBeenCalledWith("meeting", "installed", { apiKey: "007" }));
  });

  it("preserves the typed secret when the host returns a failed save result", async () => {
    const card = makePluginCard({
      id: "secret-extension", configSchema: { properties: { token: { type: "string", format: "secret" } } },
    });
    const setSecret = vi.fn(async () => ({ ok: false as const, error: "plugin-config-secret-save-failed" }));
    Object.defineProperty(window, "ave", {
      value: { pluginConfig: {
        get: vi.fn(async () => ({ ok: true as const, sourceToken: "installed" as const, schema: card.configSchema ?? null, config: {} })), set: vi.fn(), setSecret,
        listSecretKeys: vi.fn(async () => ({ ok: true as const, sourceToken: "installed" as const, keys: [] })),
      } }, writable: true, configurable: true,
    });
    stubPluginCards(vi.fn(async () => [card]));
    render(<PluginConfigTab />);
    await waitFor(() => expect(screen.getByTestId("pcfg:secret-extension:token:input")).toBeEnabled());
    fireEvent.change(screen.getByTestId("pcfg:secret-extension:token:input"), { target: { value: "typed-secret" } });
    fireEvent.click(screen.getByTestId("pcfg:secret-extension:token:save"));
    await waitFor(() => expect(setSecret).toHaveBeenCalledWith("secret-extension", "installed", "token", "typed-secret"));
    await waitFor(() => expect(screen.getByTestId("pcfg:secret-extension:token:save")).not.toBeDisabled());
    expect(screen.getByTestId("pcfg:secret-extension:token:input")).toHaveValue("typed-secret");
  });

  it("renders the typed form when manifest declares configSchema and routes secrets through setSecret", async () => {
    // Override the cards mock with a plugin that declares a typed schema including one secret key.
    const mockCardsTyped = vi.fn(async () => [
      makePluginCard({
        id: "with-schema",
        name: "Schema Plugin",
        description: "Has configSchema",
        configSchema: {
          properties: {
            endpoint: { type: "string", title: "Endpoint", default: "https://api" },
            apiKey: { type: "string", format: "secret", title: "API Key" },
          },
        },
      }),
    ]);
    const mockGetTyped = vi.fn(async () => ({ ok: true as const, sourceToken: "installed" as const, schema: (await mockCardsTyped())[0]?.configSchema ?? null, config: {} }));
    const mockSetTyped = vi.fn(async () => ({ ok: true as const, config: { endpoint: "https://api" } }));
    const mockSetSecret = vi.fn(async () => ({ ok: true as const }));

    Object.defineProperty(window, "ave", {
      value: {
        pluginConfig: {
          get: mockGetTyped,
          set: mockSetTyped,
          getSchema: vi.fn(),
          setSecret: mockSetSecret,
          listSecretKeys: vi.fn(async () => ({ ok: true as const, sourceToken: "installed" as const, keys: [] })),
        },
      },
      writable: true,
      configurable: true,
    });
    stubPluginCards(mockCardsTyped);
    Object.defineProperty(window, "aveHost", {
      value: { takePluginMarketplaceApi: () => null },
      writable: true,
      configurable: true,
    });

    render(<PluginConfigTab />);

    // The schema-driven form renders fields with deriveLabel("Endpoint"/"API Key").
    await waitFor(() => {
      expect(screen.getByText("Endpoint")).toBeInTheDocument();
      expect(screen.getByText("API Key")).toBeInTheDocument();
    });

    // Legacy raw-KV editor must NOT render — the "+ 추가" button is the marker.
    expect(screen.queryByText("+ 추가")).toBeNull();

    // The manifest labels can render before the settings source enables the form.
    const secretInput = await waitFor(() => {
      const input = screen.getByTestId("pcfg:with-schema:apiKey:input");
      expect(input).toBeEnabled();
      return input;
    });
    fireEvent.change(secretInput, { target: { value: "sk-LIVE" } });
    const secretSave = screen.getByTestId("pcfg:with-schema:apiKey:save");
    expect(secretSave).toBeEnabled();
    fireEvent.click(secretSave);
    await waitFor(() => {
      expect(mockSetSecret).toHaveBeenCalledWith("with-schema", "installed", "apiKey", "sk-LIVE");
      expect(mockSetTyped).not.toHaveBeenCalledWith(
        "with-schema",
        "installed",
        expect.objectContaining({ apiKey: "sk-LIVE" }),
      );
    });

    expect(screen.getByTestId("pcfg:with-schema:endpoint:save")).toBeInTheDocument();
  });

  it("says which option was refused and why", async () => {
    const configSchema = { properties: { endpoint: { type: "string" as const, format: "uri" as const, title: "Endpoint", default: "" } } };
    const set = vi.fn(async () => ({
      ok: false as const, error: "plugin-config-save-failed", invalidOption: { key: "endpoint", format: "uri" },
    }));
    Object.defineProperty(window, "ave", {
      value: { pluginConfig: {
        get: vi.fn(async () => ({ ok: true as const, sourceToken: "installed" as const, schema: configSchema, config: {} })), set,
        listSecretKeys: vi.fn(async () => ({ ok: true as const, sourceToken: "installed" as const, keys: [] })),
      } },
      writable: true,
      configurable: true,
    });
    stubPluginCards(vi.fn(async () => [makePluginCard({ id: "with-schema", configSchema })]));
    Object.defineProperty(window, "aveHost", {
      value: { takePluginMarketplaceApi: () => null },
      writable: true,
      configurable: true,
    });
    render(<PluginConfigTab />);
    // The form is built anew once the settings source is known.
    await waitFor(() => expect(screen.getByLabelText(/^Endpoint/)).toBeEnabled());
    fireEvent.change(screen.getByLabelText(/^Endpoint/), { target: { value: "nowhere" } });
    fireEvent.click(screen.getByTestId("pcfg:with-schema:endpoint:save"));
    const reason = "Endpoint: uri 형식이어야 합니다.";
    await waitFor(() => expect(screen.getAllByText(reason).some((shown) => shown.getAttribute("role") === "alert")).toBe(true));
    expect(set).toHaveBeenCalledExactlyOnceWith("with-schema", "installed", { endpoint: "nowhere" });
  });

  it("falls back to the legacy raw key/value editor when manifest has NO configSchema", async () => {
    // Use the original mock from the outer `beforeEach`. Re-install here explicitly because this describe block does not share
    // the parent's hooks.
    Object.defineProperty(window, "ave", {
      value: {
        pluginConfig: { get: mockGet, set: mockSet },
      },
      writable: true,
      configurable: true,
    });
    stubPluginCards(mockCards);
    Object.defineProperty(window, "aveHost", {
      value: { takePluginMarketplaceApi: () => null },
      writable: true,
      configurable: true,
    });

    render(<PluginConfigTab />);

    // Legacy `+ 추가` button proves the raw KV editor is used.
    await waitFor(() => {
      expect(screen.getByText("+ 추가")).toBeInTheDocument();
    });
  });
});

describe("PluginConfigTab — option saves in a row", () => {
  type Answer = "stored" | "stored, not restarted" | "refused";
  /** A host that stores the whole option set it is sent, once the test answers the write. */
  function host() {
    const configSchema = { properties: { first: { type: "string" as const }, second: { type: "string" as const } } };
    const store: { config: Record<string, unknown> } = { config: { first: "a", second: "b" } };
    const answers: Array<(answer: Answer) => Promise<void>> = [];
    const set = vi.fn((_id: string, _source: string, config: Record<string, unknown>) => new Promise((resolve) => {
      answers.push(async (answer) => act(async () => {
        if (answer !== "refused") store.config = config;
        resolve(answer !== "refused" ? { ok: true, config, ...(answer === "stored" ? {} : { restartError: "still stopping" }) } : { ok: false, error: "plugin-config-save-failed" });
      }));
    }));
    Object.assign(window.ave, { pluginConfig: {
      get: async (id: string) => ({ ok: true, sourceToken: "installed", schema: configSchema, config: id === "options" ? store.config : {} }), set,
    } });
    stubPluginCards(vi.fn(async () => [makePluginCard({ id: "options", name: "Options", configSchema }), makePluginCard({ id: "other", name: "Other", configSchema })]));
    return { store, answers, set };
  }
  const input = (key: string) => document.getElementById(`pcfg:options:${key}`) as HTMLInputElement;
  const saveButton = (key: string) => screen.getByTestId(`pcfg:options:${key}:save`);
  async function openPage() {
    const page = render(<PluginConfigTab initialPluginId="options" />);
    await waitFor(() => { expect(input("first")).toBeEnabled(); expect(input("second")).toHaveValue("b"); });
    return page;
  }

  it.each([["stored", { first: "a2", second: "b2" }], ["stored, not restarted", { first: "a2", second: "b2" }], ["refused", { first: "a", second: "b2" }]] as const)(
    "sends the second option with the answered state of the first (%s)", async (answer, stored) => {
      const { store, answers } = host();
      await openPage();
      fireEvent.change(input("first"), { target: { value: "a2" } });
      fireEvent.change(input("second"), { target: { value: "b2" } });
      fireEvent.click(saveButton("first"));
      fireEvent.click(saveButton("second"));
      fireEvent.keyDown(input("second"), { key: "Enter" });
      await answers[0](answer);
      expect(input("second")).toHaveValue("b2");
      if (answers.length === 1) fireEvent.click(saveButton("second"));
      await answers[1]("stored");
      expect(store.config).toEqual(stored);
    });

  it("shows the stored value and says that the extension did not restart", async () => {
    const { store, answers } = host();
    await openPage();
    fireEvent.change(input("first"), { target: { value: "a2" } });
    fireEvent.click(saveButton("first"));
    await answers[0]("stored, not restarted");
    expect(await screen.findByText(t("pluginConfigTab.savedNotRestarted"))).toBeInTheDocument();
    expect(screen.queryByText(t("pluginConfigTab.errorSave"))).toBeNull();
    expect(store.config.first).toBe("a2");
    expect(input("first")).toHaveValue("a2");
  });

  it.each(["another extension", "another page"])("waits for the running save after coming back from %s", async (left) => {
    const { store, answers, set } = host();
    const page = await openPage();
    fireEvent.change(input("first"), { target: { value: "a2" } });
    fireEvent.click(saveButton("first"));
    if (left === "another page") {
      page.unmount();
      await openPage();
    } else {
      fireEvent.click(screen.getByText("Other"));
      await waitFor(() => expect(document.getElementById("pcfg:other:first")).toBeEnabled());
      fireEvent.click(screen.getByText("Options"));
      await waitFor(() => expect(input("first")).toBeEnabled());
    }
    fireEvent.change(input("second"), { target: { value: "b2" } });
    expect(saveButton("second")).toBeDisabled();
    fireEvent.keyDown(input("second"), { key: "Enter" });
    expect(set).toHaveBeenCalledTimes(1);
    await answers[0]("stored");
    await waitFor(() => expect(saveButton("second")).toBeEnabled());
    expect(input("first")).toHaveValue("a2");
    fireEvent.click(saveButton("second"));
    await answers[1]("stored");
    expect(store.config).toEqual({ first: "a2", second: "b2" });
  });
});

describe("PluginConfigTab — unreadable record of installed extensions", () => {
  const openWith = async (state: () => Promise<unknown>, cards: PluginCardSummary[] = []) => {
    setRendererApi({ listPluginCards: vi.fn(async () => cards), getPluginRegistryState: vi.fn(state), listPluginUiExtensions: vi.fn(async () => []) });
    render(<PluginConfigTab />);
    await waitFor(() => expect(screen.queryByText(t("pluginConfigTab.loading"))).toBeNull());
  };

  it.each([
    ["unreadable", "pluginConfigTab.registryUnreadableDetail"],
    ["pending-review", "pluginConfigTab.registryPendingReviewDetail"],
  ] as const)("says that the record is %s and does not claim that nothing is installed", async (state, detail) => {
    await openWith(async () => ({ state }));
    const notice = screen.getByTestId("plugin-config:registry-unreadable");
    expect(notice).toHaveAttribute("role", "alert");
    expect(notice).toHaveTextContent(t("pluginConfigTab.registryUnreadableTitle"));
    expect(notice).toHaveTextContent(t(detail, { tabPermissions: t("settingsContent.tabPermissions"), homeTrustTitle: t("permissionsTab.homeTrustTitle") }));
    expect(screen.queryByText(t("pluginConfigTab.noPluginsInstalled"))).toBeNull();
  });

  it("keeps the running extensions in the list beside the notice", async () => {
    await openWith(async () => ({ state: "unreadable" }), [makePluginCard({ active: true, runtimeLoaded: true })]);
    expect(screen.getByTestId("plugin-config:registry-unreadable")).toBeInTheDocument();
    expect(screen.getByTestId("plugin-config:row:meeting")).toBeInTheDocument();
  });

  it("says that nothing is installed when the record can be read", async () => {
    await openWith(async () => ({ state: "readable" }));
    expect(screen.getByText(t("pluginConfigTab.noPluginsInstalled"))).toBeInTheDocument();
    expect(screen.queryByTestId("plugin-config:registry-unreadable")).toBeNull();
  });
});

describe("PluginConfigTab — auth UI", () => {
  it("shows a runtime stopping card on a fresh mount without a local toggle", async () => {
    const setPluginEnabled = vi.fn();
    const cards = vi.fn(async (): Promise<PluginCardSummary[]> => [makePluginCard({
      active: false, runtimeLoaded: false, loadStatus: "disabled" as const, stopping: true,
    })]);
    setRendererApi({ listPluginCards: cards, setPluginEnabled, listPluginUiExtensions: vi.fn(async () => []) });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      render(<PluginConfigTab />);
      const toggle = await screen.findByTestId("plugin-config:enabled-toggle:meeting");
      expect(toggle).toBeDisabled();
      expect(toggle).toHaveAttribute("aria-busy", "true");
      expect(screen.getByTestId("plugin-config:stopping:meeting")).toHaveTextContent(/^중지 중…$/);
      expect(screen.queryByText(/unconfirmed; retry/)).toBeNull();
      fireEvent.click(toggle);
      expect(setPluginEnabled).not.toHaveBeenCalled();
      expect(screen.getByTestId("plugin-config:row-status:meeting")).toHaveTextContent("중지 중…");
      expect(screen.getByTestId("plugin-config:detail-status:meeting")).toHaveTextContent("중지 중…");
      cards.mockResolvedValue([makePluginCard({ active: false, runtimeLoaded: false, loadStatus: "disabled" as const, stopping: false })]);
      await act(async () => { await vi.advanceTimersByTimeAsync(750); });
      expect(screen.queryByTestId("plugin-config:stopping:meeting")).toBeNull();
      expect(toggle).not.toBeDisabled();
      expect(toggle).toHaveAttribute("aria-busy", "false");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the stopping message and busy switch through the call ceiling and card refreshes", async () => {
    let finish!: (result: { ok: true }) => void;
    const toggleResult = new Promise<{ ok: true }>((resolve) => { finish = resolve; });
    const setPluginEnabled = vi.fn(() => toggleResult);
    let refresh!: () => void;
    const cards = vi.fn(async (): Promise<PluginCardSummary[]> => [makePluginCard({ active: true, runtimeLoaded: true })]);
    setRendererApi({
      listPluginCards: cards,
      setPluginEnabled,
      onPluginEnabledChanged: (listener: () => void) => {
        refresh = listener;
        return () => undefined;
      },
      listPluginUiExtensions: vi.fn(async () => []),
    });
    const view = render(<PluginConfigTab />);
    const toggle = await screen.findByTestId("plugin-config:enabled-toggle:meeting");
    fireEvent.click(toggle);
    expect(setPluginEnabled).toHaveBeenCalledWith("meeting", false);
    const expectStopping = () => {
      expect(screen.getByTestId("plugin-config:enabled-toggle:meeting")).toBeDisabled();
      expect(screen.getByTestId("plugin-config:enabled-toggle:meeting")).toHaveAttribute("aria-busy", "true");
      expect(screen.getByTestId("plugin-config:stopping:meeting")).toHaveTextContent(/^중지 중…$/);
    };
    expectStopping();
    vi.useFakeTimers();
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      cards.mockResolvedValue([makePluginCard({ active: false, runtimeLoaded: false, loadStatus: "disabled", stopping: true })]);
      await act(async () => { refresh(); });
      view.rerender(<PluginConfigTab />);
      expect(cards.mock.calls.length).toBeGreaterThan(1);
      expectStopping();
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expectStopping();
      cards.mockResolvedValue([makePluginCard({ active: false, runtimeLoaded: false, loadStatus: "disabled" })]);
      await act(async () => { finish({ ok: true }); });
      expect(screen.queryByTestId("plugin-config:stopping:meeting")).toBeNull();
      expect(screen.getByTestId("plugin-config:enabled-toggle:meeting")).not.toBeDisabled();
      expect(screen.getByTestId("plugin-config:enabled-toggle:meeting")).toHaveAttribute("data-state", "unchecked");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps auth UI available for inactive loaded plugins while hiding model tools", async () => {
    const cards = vi.fn(async () => [
      makePluginCard({
        id: "inactive-auth-plugin",
        name: "Inactive Auth Plugin",
        description: "Inactive but runtime-loaded",
        loadStatus: "disabled" as const,
        active: false,
        runtimeLoaded: true,
        auth: {
          label: "Token auth",
          statusTool: "inactive_status",
          loginTool: "inactive_login",
        },
      }),
    ]);
    const callPluginMethod = vi.fn(async (tool: string) =>
      tool === "inactive_status" ? { authenticated: false } : { ok: true },
    );

    Object.defineProperty(window, "ave", {
      value: {
        pluginConfig: {
          get: vi.fn(async () => ({ ok: true as const, sourceToken: "installed" as const, schema: null, config: {} })),
          set: vi.fn(async () => ({ ok: true as const, config: {} })),
          listSecretKeys: vi.fn(async () => ({ ok: true as const, sourceToken: "installed" as const, keys: [] })),
        },
      },
      writable: true,
      configurable: true,
    });
    Object.defineProperty(window, "aveApi", {
      value: {
        callPluginMethod,
        onPluginEnabledChanged: vi.fn(() => () => undefined),
        setPluginEnabled: vi.fn(async () => ({ ok: true as const })),
        listPluginUiExtensions: vi.fn(async () => []),
      },
      writable: true,
      configurable: true,
    });
    stubPluginCards(cards);
    Object.defineProperty(window, "aveHost", {
      value: { takePluginMarketplaceApi: () => null },
      writable: true,
      configurable: true,
    });

    render(<PluginConfigTab />);

    const loginButton = await screen.findByTestId("plugin-auth-login-inactive-auth-plugin");
    expect(loginButton).toHaveTextContent("로그인");
    expect(screen.getByTestId("plugin-config:enabled-toggle:inactive-auth-plugin")).toHaveAttribute("data-state", "unchecked");
    expect(screen.getByTestId("plugin-config:tools-hidden-note:inactive-auth-plugin")).toBeInTheDocument();
    await waitFor(() => {
      expect(callPluginMethod).toHaveBeenCalledWith("inactive_status");
    });
  });

  it("lists what an enabled extension does by itself and allows it with one button, with no dialog", async () => {
    let enabled = false;
    let approved = false;
    const started = new Set<(payload: { pluginId: string }) => void>();
    const hash = "c".repeat(64);
    const cards = vi.fn(async () => [makePluginCard({
      id: "digest-plugin",
      name: "Digest Plugin",
      description: "Morning digest",
      loadStatus: enabled ? ("loaded" as const) : ("disabled" as const),
      active: enabled,
      runtimeLoaded: enabled,
    })]);
    const setPluginEnabled = vi.fn(async (_id: string, next: boolean) => {
      enabled = next;
      return { ok: true as const };
    });
    // Like the host: no subject is bound until the plugin runs.
    const getPluginBackgroundEffects = vi.fn(async (pluginId: string) => enabled
      ? {
        ok: true as const, pluginId, name: "Digest Plugin", reviewSha256: hash, declared: true, approved,
        work: { networkHosts: ["api.example.test"], networkReason: null, alerts: [{ id: "digest", label: { en: "Morning digest" } }], suggestions: [], llm: false, workers: false },
        allowedWork: null,
      }
      : { ok: false as const, error: "background-effects-unavailable" });
    const approvePluginBackgroundEffects = vi.fn(async (input: { pluginId: string; reviewSha256: string }) => {
      approved = true;
      return { ok: true as const, ...input };
    });
    Object.defineProperty(window, "ave", {
      value: {
        pluginConfig: {
          get: vi.fn(async () => ({ ok: true as const, sourceToken: "installed" as const, schema: null, config: {} })),
          set: vi.fn(async () => ({ ok: true as const, config: {} })),
          listSecretKeys: vi.fn(async () => ({ ok: true as const, sourceToken: "installed" as const, keys: [] })),
        },
      },
      writable: true,
      configurable: true,
    });
    Object.defineProperty(window, "aveApi", {
      value: {
        onPluginEnabledChanged: vi.fn(() => () => undefined),
        onPluginRuntimeUpdated: vi.fn((listener: (payload: { pluginId: string }) => void) => {
          started.add(listener);
          return () => { started.delete(listener); };
        }),
        setPluginEnabled,
        getPluginBackgroundEffects,
        approvePluginBackgroundEffects,
        listPluginUiExtensions: vi.fn(async () => []),
      },
      writable: true,
      configurable: true,
    });
    stubPluginCards(cards);
    Object.defineProperty(window, "aveHost", {
      value: { takePluginMarketplaceApi: () => null },
      writable: true,
      configurable: true,
    });

    render(<PluginConfigTab />);

    fireEvent.click(await screen.findByTestId("plugin-config:enabled-toggle:digest-plugin"));
    await waitFor(() => expect(setPluginEnabled).toHaveBeenCalledWith("digest-plugin", true));
    act(() => { for (const listener of started) listener({ pluginId: "digest-plugin" }); });
    const row = await screen.findByTestId("plugin-config:background-work:digest-plugin");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(row).toHaveTextContent("api.example.test");
    expect(row).toHaveTextContent("Morning digest");
    expect(row).toHaveTextContent("아직 허용하지 않아 멈춰 있습니다.");
    expect(approvePluginBackgroundEffects).not.toHaveBeenCalled();
    fireEvent.click(within(row).getByRole("button", { name: "허용" }));
    await waitFor(() => expect(row).toHaveTextContent("허용됨"));
    expect(approvePluginBackgroundEffects).toHaveBeenCalledExactlyOnceWith({ pluginId: "digest-plugin", reviewSha256: hash });
    expect(within(row).queryByRole("button")).toBeNull();
  });

  it("asks again in the selected extension's settings once what it does by itself changes", async () => {
    let approved = true;
    let refresh: (() => void) | undefined;
    const cards = vi.fn(async () => [makePluginCard({ id: "digest-plugin", name: "Digest Plugin", description: "Morning digest" })]);
    const getPluginBackgroundEffects = vi.fn(async (pluginId: string) => ({
      ok: true as const, pluginId, reviewSha256: approved ? "a".repeat(64) : "b".repeat(64), declared: true, approved,
      work: { networkHosts: ["api.example.test"], networkReason: null, alerts: [], suggestions: [], llm: true, workers: false },
      allowedWork: approved ? null : { networkHosts: [], networkReason: null, alerts: [], suggestions: [], llm: true, workers: false },
    }));
    Object.defineProperty(window, "ave", {
      value: {
        pluginConfig: {
          get: vi.fn(async () => ({ ok: true as const, sourceToken: "installed" as const, schema: null, config: {} })),
          set: vi.fn(async () => ({ ok: true as const, config: {} })),
          listSecretKeys: vi.fn(async () => ({ ok: true as const, sourceToken: "installed" as const, keys: [] })),
        },
      },
      writable: true,
      configurable: true,
    });
    Object.defineProperty(window, "aveApi", {
      value: {
        onPluginEnabledChanged: vi.fn((listener: () => void) => { refresh = listener; return () => undefined; }),
        getPluginBackgroundEffects,
        listPluginUiExtensions: vi.fn(async () => []),
      },
      writable: true,
      configurable: true,
    });
    stubPluginCards(cards);
    Object.defineProperty(window, "aveHost", {
      value: { takePluginMarketplaceApi: () => null },
      writable: true,
      configurable: true,
    });

    render(<PluginConfigTab />);

    await screen.findByTestId("plugin-config:enabled-toggle:digest-plugin");
    await waitFor(() => expect(getPluginBackgroundEffects).toHaveBeenCalledWith("digest-plugin"));
    const row = await screen.findByTestId("plugin-config:background-work:digest-plugin");
    expect(row).toHaveTextContent("허용됨");
    approved = false;
    act(() => refresh?.());
    expect(await within(row).findByRole("button", { name: "허용" })).toBeEnabled();
    expect(row).toHaveTextContent("새로 추가된 작업은 아직 허용하지 않아 멈춰 있습니다.");
    expect(within(row).getByTestId("background-work:new").closest("li")).toHaveTextContent("api.example.test");
  });

  it("says why an extension from an unknown source cannot be allowed, and offers no button", async () => {
    const cards = vi.fn(async () => [makePluginCard({ id: "digest-plugin", name: "Digest Plugin", description: "Morning digest" })]);
    const getPluginBackgroundEffects = vi.fn(async (pluginId: string) => ({
      ok: true as const, pluginId, name: "Digest Plugin", reviewSha256: null, declared: true, approved: false,
      work: { networkHosts: ["api.example.test"], networkReason: null, alerts: [], suggestions: [], llm: false, workers: false },
      allowedWork: null,
    }));
    Object.defineProperty(window, "ave", {
      value: {
        pluginConfig: {
          get: vi.fn(async () => ({ ok: true as const, sourceToken: "installed" as const, schema: null, config: {} })),
          set: vi.fn(async () => ({ ok: true as const, config: {} })),
          listSecretKeys: vi.fn(async () => ({ ok: true as const, sourceToken: "installed" as const, keys: [] })),
        },
      },
      writable: true,
      configurable: true,
    });
    Object.defineProperty(window, "aveApi", {
      value: { getPluginBackgroundEffects, listPluginUiExtensions: vi.fn(async () => []) },
      writable: true,
      configurable: true,
    });
    stubPluginCards(cards);
    Object.defineProperty(window, "aveHost", {
      value: { takePluginMarketplaceApi: () => null },
      writable: true,
      configurable: true,
    });

    render(<PluginConfigTab />);

    const row = await screen.findByTestId("plugin-config:background-work:digest-plugin");
    expect(row).toHaveTextContent("설치 출처를 확인할 수 없어 허용할 수 없습니다. 마켓플레이스에서 다시 설치하세요.");
    expect(within(row).queryByRole("button")).toBeNull();
  });

  it("keeps the switch for a disabled plugin whose runtime is retired, so it can be re-enabled", async () => {
    // What the runtime reports after a disable: the generation is retired, so nothing is loaded (`runtimeLoaded: false`), and
    // the card is `disabled`. The switch is the only way back to enabled.
    let enabled = false;
    const disabledCard = () => (makePluginCard({
      id: "retired-plugin",
      name: "Retired Plugin",
      description: "Disabled and retired",
      loadStatus: enabled ? ("loaded" as const) : ("disabled" as const),
      active: enabled,
      runtimeLoaded: enabled,
    }));
    const cards = vi.fn(async () => [disabledCard()]);
    const setPluginEnabled = vi.fn(async (_id: string, next: boolean) => {
      enabled = next;
      return { ok: true as const };
    });

    Object.defineProperty(window, "ave", {
      value: {
        pluginConfig: {
          get: vi.fn(async () => ({ ok: true as const, sourceToken: "installed" as const, schema: null, config: {} })),
          set: vi.fn(async () => ({ ok: true as const, config: {} })),
          listSecretKeys: vi.fn(async () => ({ ok: true as const, sourceToken: "installed" as const, keys: [] })),
        },
      },
      writable: true,
      configurable: true,
    });
    Object.defineProperty(window, "aveApi", {
      value: {
        onPluginEnabledChanged: vi.fn(() => () => undefined),
        setPluginEnabled,
        listPluginUiExtensions: vi.fn(async () => []),
      },
      writable: true,
      configurable: true,
    });
    stubPluginCards(cards);
    Object.defineProperty(window, "aveHost", {
      value: { takePluginMarketplaceApi: () => null },
      writable: true,
      configurable: true,
    });

    render(<PluginConfigTab />);

    const toggle = await screen.findByTestId("plugin-config:enabled-toggle:retired-plugin");
    expect(toggle).toHaveAttribute("data-state", "unchecked");
    expect(toggle).not.toBeDisabled();
    expect(screen.queryByText("실행 불가")).toBeNull();

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(setPluginEnabled).toHaveBeenCalledWith("retired-plugin", true);
    });
    await waitFor(() => {
      expect(screen.getByTestId("plugin-config:enabled-toggle:retired-plugin")).toHaveAttribute("data-state", "checked");
    });
  });

  it("shows the localized start question when toggling a waiting extension", async () => {
    setRendererApi({
      listPluginCards: vi.fn(async () => [makePluginCard({ active: false, runtimeLoaded: false, loadStatus: "disabled" })]),
      setPluginEnabled: vi.fn(async () => ({ ok: false, error: "plugin-start-awaiting-answer", message: "Backend detail" })),
      listPluginUiExtensions: vi.fn(async () => []),
    });
    render(<PluginConfigTab />);
    fireEvent.click(await screen.findByTestId("plugin-config:enabled-toggle:meeting"));
    expect(await screen.findByText(t("formatIpcError.pluginStartAwaitingAnswer"))).toBeInTheDocument();
    expect(screen.queryByText("Backend detail")).toBeNull();
  });

  it("shows a kept switch-on as on and waiting, and a click takes it back", async () => {
    const pending = (enableKept: boolean) => makePluginCard({
      active: false, runtimeLoaded: false, loadStatus: enableKept ? "disabled" : "failed", enableKept,
    });
    const cards = vi.fn(async (): Promise<PluginCardSummary[]> => [pending(false)]);
    let refresh!: () => void;
    const setPluginEnabled = vi.fn(async (_pluginId: string, enabled: boolean) => {
      cards.mockResolvedValue([pending(enabled)]);
      refresh();
      return enabled ? { ok: false, error: "enable-deferred", message: t("mainDialog.pluginEnableDeferred") } : { ok: true };
    });
    setRendererApi({
      listPluginCards: cards,
      setPluginEnabled,
      onPluginRuntimeUpdated: (listener: () => void) => {
        refresh = listener;
        return () => undefined;
      },
      listPluginUiExtensions: vi.fn(async () => []),
    });
    render(<PluginConfigTab />);
    const toggle = () => screen.getByTestId("plugin-config:enabled-toggle:meeting");
    expect(await screen.findByTestId("plugin-config:enabled-toggle:meeting")).toHaveAttribute("data-state", "unchecked");

    fireEvent.click(toggle());
    expect(await screen.findByTestId("plugin-config:enable-kept:meeting")).toHaveTextContent(t("mainDialog.pluginEnableDeferred"));
    await waitFor(() => expect(toggle()).not.toBeDisabled());
    expect(toggle()).toHaveAttribute("data-state", "checked");
    expect(screen.getByTestId("plugin-config:row-status:meeting")).toHaveTextContent(t("pluginConfigTab.statusStopping"));
    expect(screen.getByTestId("plugin-config:detail-status:meeting")).toHaveTextContent(t("pluginConfigTab.statusStopping"));

    fireEvent.click(toggle());
    await waitFor(() => expect(screen.queryByTestId("plugin-config:enable-kept:meeting")).toBeNull());
    expect(toggle()).toHaveAttribute("data-state", "unchecked");
    expect(setPluginEnabled.mock.calls).toEqual([["meeting", true], ["meeting", false]]);
  });

  it("does not render an active-state switch for failed plugins", async () => {
    const cards = vi.fn(async () => [
      makePluginCard({
        id: "failed-plugin",
        name: "Failed Plugin",
        description: "Failed runtime",
        loadStatus: "failed" as const,
        active: false,
        runtimeLoaded: false,
      }),
    ]);

    Object.defineProperty(window, "ave", {
      value: {
        pluginConfig: {
          get: vi.fn(async () => ({ ok: true as const, sourceToken: "installed" as const, schema: null, config: {} })),
          set: vi.fn(async () => ({ ok: true as const, config: {} })),
          listSecretKeys: vi.fn(async () => ({ ok: true as const, sourceToken: "installed" as const, keys: [] })),
        },
      },
      writable: true,
      configurable: true,
    });
    Object.defineProperty(window, "aveApi", {
      value: {
        onPluginEnabledChanged: vi.fn(() => () => undefined),
        listPluginUiExtensions: vi.fn(async () => []),
      },
      writable: true,
      configurable: true,
    });
    stubPluginCards(cards);
    Object.defineProperty(window, "aveHost", {
      value: { takePluginMarketplaceApi: () => null },
      writable: true,
      configurable: true,
    });

    render(<PluginConfigTab />);

    expect(await screen.findByTestId("plugin-config:detail-status:failed-plugin")).toHaveTextContent("실패");
    expect(screen.queryByTestId("plugin-config:enabled-toggle:failed-plugin")).toBeNull();
    expect(screen.getByText("실행 불가")).toBeInTheDocument();
  });

  it("uses loginTool even when a plugin also declares detached UI views", async () => {
    const cards = vi.fn(async () => [
      makePluginCard({
        id: "token-plugin",
        name: "Token Plugin",
        description: "Uses plugin UI auth",
        auth: {
          label: "Token auth",
          statusTool: "token_status",
          loginTool: "token_login",
          logoutTool: "token_logout",
        },
      }),
    ]);
    const callPluginMethod = vi.fn(async (tool: string) =>
      tool === "token_status" ? { authenticated: false } : { ok: true },
    );

    Object.defineProperty(window, "ave", {
      value: {
        pluginConfig: {
          get: vi.fn(async () => ({ ok: true as const, sourceToken: "installed" as const, schema: null, config: {} })),
          set: vi.fn(async () => ({ ok: true as const, config: {} })),
          listSecretKeys: vi.fn(async () => ({ ok: true as const, sourceToken: "installed" as const, keys: [] })),
        },
      },
      writable: true,
      configurable: true,
    });
    Object.defineProperty(window, "aveApi", {
      value: {
        callPluginMethod,
        listPluginUiExtensions: vi.fn(async () => []),
      },
      writable: true,
      configurable: true,
    });
    stubPluginCards(cards);
    Object.defineProperty(window, "aveHost", {
      value: { takePluginMarketplaceApi: () => null },
      writable: true,
      configurable: true,
    });

    render(<PluginConfigTab />);

    const loginButton = await screen.findByTestId("plugin-auth-login-token-plugin");
    expect(loginButton).toHaveTextContent("로그인");
    fireEvent.click(loginButton);

    await waitFor(() => {
      expect(callPluginMethod).toHaveBeenCalledWith("token_login", undefined, {
        userAction: true,
      });
    });
  });
});

describe("PluginConfigSchemaForm — values prop sync", () => {
  it("re-syncs draft when values prop changes after mount (regression: outlook.com persistence)", async () => {
    // 회귀 가드. PluginConfigTab 의 savedConfig fetch 가 async 라
    // PluginConfigSchemaForm 은 처음에 빈 values 로 마운트된다. 이후
    // savedConfig 가 도착해 values 가 바뀌어도 useState lazy-init 이라
    // draft 가 그대로 비어 있어 사용자에게는 "저장한 값이 사라진" 것처럼
    // 보였다. useEffect([values]) 로 동기화해서 막는다.
    const schema = {
      properties: {
        meetingDetectorAllowedSenderDomains: {
          type: "array" as const,
          title: "허용 도메인",
          items: { type: "string" as const },
        },
      },
    };

    const { rerender } = render(
      <PluginConfigSchemaForm
        pluginId="sampleassistant"
        schema={schema}
        values={{}}
        secretsPresent={{}}
        onSave={async () => {}}
        onSetSecret={async () => {}}
        onResetField={async () => {}}
      />,
    );
    const input = document.querySelector(
      '[id="pcfg:sampleassistant:meetingDetectorAllowedSenderDomains"]',
    ) as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.value).toBe("");

    rerender(
      <PluginConfigSchemaForm
        pluginId="sampleassistant"
        schema={schema}
        values={{ meetingDetectorAllowedSenderDomains: ["outlook.com"] }}
        secretsPresent={{}}
        onSave={async () => {}}
        onSetSecret={async () => {}}
        onResetField={async () => {}}
      />,
    );

    await waitFor(() => {
      expect(input.value).toBe("outlook.com");
    });
  });

  it("does not preserve schema defaults as dirty values when saved values arrive asynchronously", async () => {
    const schema = {
      properties: {
        apiKeySource: {
          type: "string" as const,
          title: "STT key source",
          enum: ["host", "plugin"],
          default: "host",
        },
      },
    };

    const { rerender } = render(
      <PluginConfigSchemaForm
        pluginId="meeting"
        schema={schema}
        values={{ apiKeySource: "host" }}
        secretsPresent={{}}
        onSave={async () => {}}
        onSetSecret={async () => {}}
        onResetField={async () => {}}
      />,
    );
    const select = document.querySelector(
      '[id="pcfg:meeting:apiKeySource"]',
    ) as HTMLSelectElement;
    expect(select).not.toBeNull();
    expect(select.value).toBe("host");

    rerender(
      <PluginConfigSchemaForm
        pluginId="meeting"
        schema={schema}
        values={{ apiKeySource: "plugin" }}
        secretsPresent={{}}
        onSave={async () => {}}
        onSetSecret={async () => {}}
        onResetField={async () => {}}
      />,
    );

    await waitFor(() => {
      expect(select.value).toBe("plugin");
    });
  });

  it("still preserves explicit unsaved edits while applying saved updates to untouched fields", async () => {
    const schema = {
      properties: {
        endpoint: {
          type: "string" as const,
          title: "Endpoint",
        },
        region: {
          type: "string" as const,
          title: "Region",
        },
      },
    };

    const { rerender } = render(
      <PluginConfigSchemaForm
        pluginId="sync-plugin"
        schema={schema}
        values={{ endpoint: "https://old.example", region: "eastus" }}
        secretsPresent={{}}
        onSave={async () => {}}
        onSetSecret={async () => {}}
        onResetField={async () => {}}
      />,
    );
    const endpoint = document.querySelector(
      '[id="pcfg:sync-plugin:endpoint"]',
    ) as HTMLInputElement;
    const region = document.querySelector(
      '[id="pcfg:sync-plugin:region"]',
    ) as HTMLInputElement;
    expect(endpoint).not.toBeNull();
    expect(region).not.toBeNull();

    fireEvent.change(endpoint, { target: { value: "https://draft.example" } });

    rerender(
      <PluginConfigSchemaForm
        pluginId="sync-plugin"
        schema={schema}
        values={{ endpoint: "https://old.example", region: "westus" }}
        secretsPresent={{}}
        onSave={async () => {}}
        onSetSecret={async () => {}}
        onResetField={async () => {}}
      />,
    );

    await waitFor(() => {
      expect(endpoint.value).toBe("https://draft.example");
      expect(region.value).toBe("westus");
    });
  });
});

it("opens a requested plugin under the existing anchor and updates its unseen badge", async () => {
  const cards = [
    makePluginCard({
      id: "other",
      name: "Other",
      description: "Other plugin",
    }),
    makePluginCard({}),
  ];
  mockCards.mockResolvedValueOnce(cards);
  const row: import("../../../shared/alerts-types.js").AlertKindRow = {
    kindKey: "meeting:summary", pluginId: "meeting", pluginLabel: "Meeting", reasoning: "Review completed meetings.",
    declaration: { id: "summary", label: { en: "Meeting summary" }, defaultEnabled: false, visibility: "user-visible", summary: { en: "Review meeting" }, prompt: { en: "Review meeting" } },
    choice: { enabled: false, osNotification: false, visibility: "user-visible", seenByUser: false }, blockedByPredecessor: null, predecessor: null,
  };
  let changed = () => {};
  setRendererApi({
    gitMarketplace: market,
    getSettings: async () => ({ alerts: { osNotificationsEnabled: false }, system: {} }),
    alerts: { listKinds: async () => [{ ...row, choice: { ...row.choice } }], onKindsChanged: (callback: () => void) => { changed = callback; return () => {}; } },
  });
  render(<PluginConfigTab initialPluginId="meeting" />);
  const section = await screen.findByTestId("plugin-config:enabled-toggle:meeting");
  expect(section.closest("[data-settings-section]")).toHaveAttribute("data-settings-section", "plugin-config-installed");
  expect(screen.queryByTestId("plugin-alerts:meeting")).not.toBeInTheDocument();
  expect(screen.getByTestId("alert-unseen:meeting")).toHaveTextContent("1");
  expect(screen.queryByTestId("alert-unseen:other")).toBeNull();
  row.choice.seenByUser = true;
  act(changed);
  await waitFor(() => expect(screen.queryByTestId("alert-unseen:meeting")).toBeNull());
});

describe("PluginConfigTab — stopping state", () => {
  const occurrencesOutsideList = () => screen.getAllByText("중지 중…")
    .filter((element) => !element.closest('[data-testid^="plugin-config:row:"]'));

  it("shows a stopping extension once in the detail card and announces it", async () => {
    setRendererApi({
      listPluginCards: vi.fn(async (): Promise<PluginCardSummary[]> => [makePluginCard({
        active: false, runtimeLoaded: false, loadStatus: "disabled" as const, stopping: true,
      })]),
      listPluginUiExtensions: vi.fn(async () => []),
    });
    render(<PluginConfigTab />);
    const badge = await screen.findByTestId("plugin-config:detail-status:meeting");
    expect(occurrencesOutsideList()).toHaveLength(1);
    expect(within(badge).getByRole("status")).toHaveTextContent(/^중지 중…$/);
  });

  it("replaces the loaded badge while a switch-off is running", async () => {
    setRendererApi({
      listPluginCards: vi.fn(async (): Promise<PluginCardSummary[]> => [makePluginCard({ active: true, runtimeLoaded: true })]),
      setPluginEnabled: vi.fn(() => new Promise(() => undefined)),
      listPluginUiExtensions: vi.fn(async () => []),
    });
    render(<PluginConfigTab />);
    const toggle = await screen.findByTestId("plugin-config:enabled-toggle:meeting");
    fireEvent.click(toggle);
    const badge = screen.getByTestId("plugin-config:detail-status:meeting");
    expect(badge).toHaveTextContent(/^중지 중…$/);
    expect(within(badge).getByRole("status")).toBeInTheDocument();
    expect(occurrencesOutsideList()).toHaveLength(1);
  });

  it("keeps the explanation beside the stopping badge when switching on is waiting", async () => {
    setRendererApi({
      listPluginCards: vi.fn(async (): Promise<PluginCardSummary[]> => [makePluginCard({
        active: false, runtimeLoaded: false, loadStatus: "disabled" as const, enableKept: true,
      })]),
      listPluginUiExtensions: vi.fn(async () => []),
    });
    render(<PluginConfigTab />);
    expect(await screen.findByTestId("plugin-config:enable-kept:meeting")).toHaveAttribute("role", "status");
    const badge = screen.getByTestId("plugin-config:detail-status:meeting");
    expect(badge).toHaveTextContent(/^중지 중…$/);
    expect(within(badge).queryByRole("status")).toBeNull();
    expect(occurrencesOutsideList()).toHaveLength(1);
  });
});

/** The Doctor's arm and confinement, and a running plugin's refused attempt (`docs/history/plugin-hostapi-protocol-migration.md` §9.8
 * A1, decisions 51 and 52). */
describe("PluginConfigTab — where a plugin runs, and a refused attempt", () => {
  function showCards(cards: unknown[]): void {
    Object.defineProperty(window, "ave", {
      value: { pluginConfig: { get: mockGet, set: mockSet } },
      writable: true,
      configurable: true,
    });
    stubPluginCards(vi.fn().mockResolvedValue(cards));
  }
  const base = { name: "Meeting", description: "Meeting plugin", sampleTools: [], capabilities: [], tools: [] };

  it("retries an eligible failed start once and refreshes the serving card", async () => {
    const failed = { ...base, id: "meeting", loadStatus: "failed", runtimeLoaded: false, retryStartAvailable: true };
    const loaded = { ...base, id: "meeting", loadStatus: "loaded", runtimeLoaded: true };
    let cards = [failed];
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const retryPluginStart = vi.fn(async () => {
      await pending;
      cards = [{ ...loaded, retryStartAvailable: false }];
      return { ok: true, status: "started" };
    });
    showCards(cards);
    setRendererApi({ ...window.aveApi, listPluginCards: vi.fn(async () => cards), retryPluginStart });
    render(<PluginConfigTab />);
    const retry = await screen.findByRole("button", { name: "시작 재시도" });
    fireEvent.click(retry);
    expect(retry).toBeDisabled();
    fireEvent.click(retry);
    expect(retryPluginStart).toHaveBeenCalledExactlyOnceWith("meeting");
    await act(async () => finish());
    await waitFor(() => expect(screen.queryByRole("button", { name: "시작 재시도" })).toBeNull());
    expect(screen.getByTestId("plugin-config:detail-status:meeting")).toHaveTextContent("로드됨");
  });

  it("offers host restart instead of retry for a quarantined failure", async () => {
    showCards([{ ...base, id: "meeting", loadStatus: "failed", retryStartAvailable: true,
      lifecycleQuarantined: { grantsRetained: true } }]);
    render(<PluginConfigTab />);
    expect(await screen.findByTestId("plugin-config:lifecycle-quarantined:meeting")).toHaveAttribute("data-grants-retained", "true");
    expect(screen.queryByRole("button", { name: "시작 재시도" })).toBeNull();
  });

  it("keeps a serving plugin out of the failed-start controls", async () => {
    showCards([{ ...base, id: "meeting", loadStatus: "loaded", runtimeLoaded: true, retryStartAvailable: true }]);
    render(<PluginConfigTab />);
    expect(await screen.findByTestId("plugin-config:detail-status:meeting")).toHaveTextContent("로드됨");
    expect(screen.queryByRole("button", { name: "시작 재시도" })).toBeNull();
  });

  it("shows a loaded plugin's arm and confinement on its row, and its refused restart as one muted line", async () => {
    showCards([{
      ...base,
      id: "meeting",
      loadStatus: "loaded" as const,
      arm: "child" as const,
      confinement: "macos-sandbox" as const,
      lastAttemptRefusal: {
        attempt: "restart" as const,
        kind: "incompatible-host-protocol" as const,
        message: "plugin 'meeting' declares no host protocol this app serves",
        at: "2026-10-08T00:00:00.000Z",
      },
    }]);
    render(<PluginConfigTab />);
    const arm = await screen.findByTestId("plugin-config:row-arm:meeting");
    expect(arm).toHaveTextContent("별도 프로세스 · macOS 샌드박스");
    expect(arm).toHaveAttribute("data-confinement", "macos-sandbox");
    const refusal = screen.getByTestId("plugin-config:row-refusal:meeting");
    expect(refusal).toHaveTextContent("마지막 재시작 거부됨: plugin 'meeting' declares no host protocol this app serves");
    expect(refusal).toHaveAttribute("data-attempt", "restart");
    // Nothing failed: the plugin keeps its loaded state and the Doctor stays closed.
    expect(screen.getByTestId("plugin-config:row-status:meeting")).toHaveTextContent("로드됨");
    expect(screen.queryByTestId("plugin-config:doctor-panel:meeting")).toBeNull();
  });

  it("words a refused update differently from a refused restart", async () => {
    showCards([{
      ...base,
      id: "meeting",
      loadStatus: "loaded" as const,
      arm: "child" as const,
      confinement: "unconfined" as const,
      lastAttemptRefusal: { attempt: "update" as const, kind: "incompatible-host-protocol" as const, message: "refused", at: "2026-10-08T00:00:00.000Z" },
    }]);
    render(<PluginConfigTab />);
    expect(await screen.findByTestId("plugin-config:row-refusal:meeting")).toHaveTextContent("마지막 업데이트 거부됨: refused");
    expect(screen.getByTestId("plugin-config:row-arm:meeting")).toHaveTextContent("별도 프로세스 · OS 샌드박스 없음");
  });

  it.each([
    ["failed", true, true],
    ["disabled", false, true],
    ["failed", true, false],
  ] as const)("tells a %s quarantined plugin it cannot restart until Ave restarts (doctor %s, grants retained %s)", async (loadStatus, doctor, grantsRetained) => {
    showCards([{ ...base, id: "meeting", loadStatus, lifecycleQuarantined: { grantsRetained } }]);
    render(<PluginConfigTab />);
    const line = await screen.findByTestId("plugin-config:lifecycle-quarantined:meeting");
    expect(line).toHaveTextContent("이 익스텐션이 멈췄는지 확인하지 못해 Ave 를 재시작할 때까지 다시 시작할 수 없습니다.");
    expect(line).toHaveAttribute("data-grants-retained", String(grantsRetained));
    // Folder access is claimed only for a retained sandbox grant incarnation.
    expect(line.textContent?.includes("시작 당시의 폴더 접근을 유지")).toBe(grantsRetained);
    expect(line).toHaveAttribute("role", "status");
    expect(screen.queryByTestId("plugin-config:doctor-panel:meeting") !== null).toBe(doctor);
  });

  it.each([
    ["failed", "이 익스텐션이 제때 멈추지 않아 Ave가 종료했습니다. 다시 쓰려면 껐다가 켜 주세요."],
    ["disabled", "이 익스텐션이 제때 멈추지 않아 Ave가 종료했습니다."],
  ] as const)("says that a %s plugin did not stop in time, without repair advice", async (loadStatus, text) => {
    showCards([{ ...base, id: "meeting", loadStatus, endedAtStopLimit: true }]);
    render(<PluginConfigTab />);
    const line = await screen.findByTestId("plugin-config:ended-at-stop-limit:meeting");
    expect(line.textContent?.trim()).toBe(text);
    expect(screen.queryByTestId("plugin-config:doctor-panel:meeting")).toBeNull();
  });

  it("shows no quarantine line for a plugin that is not quarantined", async () => {
    showCards([{ ...base, id: "meeting", loadStatus: "failed" as const }]);
    render(<PluginConfigTab />);
    await screen.findByTestId("plugin-config:doctor-panel:meeting");
    expect(screen.queryByTestId("plugin-config:lifecycle-quarantined:meeting")).toBeNull();
  });

  it("names the arm and that no child existed in the Doctor panel of a plugin that failed after routing", async () => {
    showCards([{
      ...base,
      id: "meeting",
      loadStatus: "failed" as const,
      installFailureKind: "sandbox-grant-outside-ceiling" as const,
      installFailureMessage: "cannot widen the child's envelope for config key 'dataDirectory'",
      arm: "child" as const,
      confinement: "not-spawned" as const,
    }]);
    render(<PluginConfigTab />);
    const arm = await screen.findByTestId("plugin-config:doctor-arm:meeting");
    expect(within(screen.getByTestId("plugin-config:doctor-panel:meeting")).getByTestId("plugin-config:doctor-arm:meeting")).toBe(arm);
    expect(arm).toHaveTextContent("실행 방식: 별도 프로세스 · 프로세스 시작 전");
    // A failed plugin's row carries the status, not a running arm.
    expect(screen.queryByTestId("plugin-config:row-arm:meeting")).toBeNull();
  });

  it.each([
    ["macos-sandbox", "macOS 샌드박스"],
    ["linux-bubblewrap", "Linux 샌드박스(bubblewrap)"],
    ["windows-mxc", "Windows 컨테이너(MXC)"],
    ["unconfined", "OS 샌드박스 없음"],
  ] as const)("names a child spawned under %s in the Doctor panel", async (confinement, text) => {
    showCards([{
      ...base,
      id: "meeting",
      loadStatus: "failed" as const,
      installFailureKind: "load-crash" as const,
      installFailureMessage: "child exited code=1",
      arm: "child" as const,
      confinement,
    }]);
    render(<PluginConfigTab />);
    expect(await screen.findByTestId("plugin-config:doctor-arm:meeting")).toHaveTextContent(`별도 프로세스 · ${text}`);
  });

  it("shows no arm for a failure before routing", async () => {
    showCards([{
      ...base,
      id: "meeting",
      loadStatus: "failed" as const,
      installFailureKind: "incompatible-app-version" as const,
      installFailureMessage: "plugin requires Ave >= 99.0.0",
    }]);
    render(<PluginConfigTab />);
    await screen.findByTestId("plugin-config:doctor-panel:meeting");
    expect(screen.queryByTestId("plugin-config:doctor-arm:meeting")).toBeNull();
  });

  /**
   * The row is a snapshot of the cards the tab last read. A refused restart
   * or update is recorded on the card AFTER the row rendered, so each case
   * below starts from a row without one, makes the attempt, and expects the
   * tab to re-read the cards (§9.8 A1, decision 52).
   */
  describe("a refusal recorded while the row is open", () => {
    const refusalOf = (attempt: "restart" | "update", message: string) => ({
      attempt, kind: "incompatible-host-protocol" as const, message, at: "2026-10-08T00:00:00.000Z",
    });
    function liveCards(initial: Record<string, unknown>): { cards: ReturnType<typeof vi.fn>; record(next: Record<string, unknown>): void } {
      let current = [initial];
      return {
        cards: vi.fn(async () => current),
        record: (next) => { current = [next]; },
      };
    }
    const loaded = { ...base, id: "meeting", loadStatus: "loaded" as const, arm: "child" as const, confinement: "unconfined" as const };

    it("shows a config save's refused restart on the open row", async () => {
      const live = liveCards(loaded);
      const set = vi.fn(async () => {
        live.record({ ...loaded, lastAttemptRefusal: refusalOf("restart", "declares no served protocol") });
        return { ok: true as const, config: {}, restartError: "Plugin config saved but runtime reload refused: declares no served protocol" };
      });
      Object.defineProperty(window, "ave", { value: { pluginConfig: { get: mockGet, set } }, writable: true, configurable: true });
      stubPluginCards(live.cards);
      render(<PluginConfigTab />);
      await screen.findByTestId("plugin-config:row-arm:meeting");
      expect(screen.queryByTestId("plugin-config:row-refusal:meeting")).toBeNull();
      const save = screen.getByRole("button", { name: "저장" });
      await waitFor(() => expect(save).toBeEnabled());
      fireEvent.click(save);
      expect(await screen.findByTestId("plugin-config:row-refusal:meeting")).toHaveTextContent("마지막 재시작 거부됨: declares no served protocol");
      expect(screen.getByTestId("plugin-config:row-status:meeting")).toHaveTextContent("로드됨");
    });

    it("drops the line when a later save's restart commits", async () => {
      const live = liveCards({ ...loaded, lastAttemptRefusal: refusalOf("restart", "declares no served protocol") });
      const set = vi.fn(async () => {
        live.record(loaded);
        return { ok: true as const, config: { apiKey: "abc" } };
      });
      Object.defineProperty(window, "ave", { value: { pluginConfig: { get: mockGet, set } }, writable: true, configurable: true });
      stubPluginCards(live.cards);
      render(<PluginConfigTab />);
      await screen.findByTestId("plugin-config:row-refusal:meeting");
      const save = screen.getByRole("button", { name: "저장" });
      await waitFor(() => expect(save).toBeEnabled());
      fireEvent.click(save);
      await waitFor(() => expect(screen.queryByTestId("plugin-config:row-refusal:meeting")).toBeNull());
    });

    it("shows a schema form save's refused restart on the open row", async () => {
      const withSchema = { ...loaded, configSchema: { properties: { mode: { type: "string", enum: ["fast", "slow"], title: "Mode" } } } };
      const live = liveCards(withSchema);
      const set = vi.fn(async () => {
        live.record({ ...withSchema, lastAttemptRefusal: refusalOf("restart", "schema save refused") });
        return { ok: true as const, config: {}, restartError: "Plugin config saved but runtime reload refused: schema save refused" };
      });
      Object.defineProperty(window, "ave", {
        value: { pluginConfig: { get: vi.fn(async () => ({ ok: true as const, sourceToken: "installed" as const, schema: withSchema.configSchema, config: {} })), set, setSecret: vi.fn(), listSecretKeys: vi.fn(async () => ({ ok: true, sourceToken: "installed" as const, keys: [] })) } },
        writable: true,
        configurable: true,
      });
      stubPluginCards(live.cards);
      render(<PluginConfigTab />);
      const mode = await waitFor(() => {
        const field = document.getElementById("pcfg:meeting:mode");
        expect(field).toBeEnabled();
        return field!;
      });
      fireEvent.change(mode, { target: { value: "slow" } });
      await waitFor(() => expect(set).toHaveBeenCalledWith("meeting", "installed", { mode: "slow" }));
      expect(await screen.findByTestId("plugin-config:row-refusal:meeting")).toHaveTextContent("마지막 재시작 거부됨: schema save refused");
    });

    it("shows a secret save's refused restart on the open row", async () => {
      const withSecret = { ...loaded, configSchema: { properties: { apiKey: { type: "string", format: "secret", title: "API Key" } } } };
      const live = liveCards(withSecret);
      const setSecret = vi.fn(async () => {
        live.record({ ...withSecret, lastAttemptRefusal: refusalOf("restart", "secret save refused") });
        return { ok: true as const, restartError: "Plugin secret saved but runtime reload refused: incompatible-host-protocol" };
      });
      Object.defineProperty(window, "ave", {
        value: { pluginConfig: { get: vi.fn(async () => ({ ok: true as const, sourceToken: "installed" as const, schema: withSecret.configSchema, config: {} })), set: vi.fn(), setSecret, listSecretKeys: vi.fn(async () => ({ ok: true, sourceToken: "installed" as const, keys: [] })) } },
        writable: true,
        configurable: true,
      });
      stubPluginCards(live.cards);
      render(<PluginConfigTab />);
      await waitFor(() => expect(screen.getByTestId("pcfg:meeting:apiKey:input")).toBeEnabled());
      fireEvent.change(screen.getByTestId("pcfg:meeting:apiKey:input"), { target: { value: "sk-live" } });
      fireEvent.click(screen.getByTestId("pcfg:meeting:apiKey:save"));
      await waitFor(() => expect(setSecret).toHaveBeenCalledWith("meeting", "installed", "apiKey", "sk-live"));
      expect(await screen.findByTestId("plugin-config:row-refusal:meeting")).toHaveTextContent("마지막 재시작 거부됨: secret save refused");
      expect(await screen.findByText(t("pluginConfigTab.savedNotRestarted"))).toBeInTheDocument();
      expect(screen.getByTestId("pcfg:meeting:apiKey:input")).toHaveValue("");
    });

    it("keeps a newer card list when an older read answers after it", async () => {
      // The first save's re-read is held; the second save commits and its re-read answers first with the refusal cleared. The
      // held read then answers with the older, refused snapshot, which must not win.
      let answerOlderRead!: (cards: unknown[]) => void;
      const cards = vi.fn()
        .mockResolvedValueOnce([loaded])
        .mockImplementationOnce(() => new Promise((resolve) => { answerOlderRead = resolve; }))
        .mockResolvedValue([loaded]);
      const set = vi.fn()
        .mockResolvedValueOnce({ ok: true, config: { apiKey: "abc" }, restartError: "Plugin config saved but runtime reload refused: older" })
        .mockResolvedValue({ ok: true, config: { apiKey: "abc" } });
      Object.defineProperty(window, "ave", { value: { pluginConfig: { get: mockGet, set } }, writable: true, configurable: true });
      stubPluginCards(cards);
      render(<PluginConfigTab />);
      await screen.findByTestId("plugin-config:row-arm:meeting");
      const save = screen.getByRole("button", { name: "저장" });
      await waitFor(() => expect(save).toBeEnabled());
      fireEvent.click(save);
      await waitFor(() => expect(cards).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(save).toBeEnabled());
      fireEvent.click(save);
      await waitFor(() => expect(cards).toHaveBeenCalledTimes(3));
      await act(async () => { await Promise.resolve(); });
      expect(screen.queryByTestId("plugin-config:row-refusal:meeting")).toBeNull();
      await act(async () => answerOlderRead([{ ...loaded, lastAttemptRefusal: refusalOf("restart", "older") }]));
      expect(screen.queryByTestId("plugin-config:row-refusal:meeting")).toBeNull();
      expect(screen.getByTestId("plugin-config:row-arm:meeting")).toBeInTheDocument();
    });

    it("shows an update refused at activation when its failed install result arrives", async () => {
      const live = liveCards(loaded);
      let installResult: ((payload: { slug: string; success: boolean; error?: string }) => void) | undefined;
      setRendererApi({
        gitMarketplace: market,
        onPluginInstallResult: (handler: typeof installResult) => { installResult = handler; return () => {}; },
      });
      Object.defineProperty(window, "ave", { value: { pluginConfig: { get: mockGet, set: mockSet } }, writable: true, configurable: true });
      stubPluginCards(live.cards);
      render(<PluginConfigTab />);
      await screen.findByTestId("plugin-config:row-arm:meeting");
      expect(installResult).toBeDefined();
      live.record({ ...loaded, lastAttemptRefusal: refusalOf("update", "update refused by host protocol") });
      act(() => installResult!({ slug: "meeting", success: false, error: "update refused by host protocol" }));
      expect(await screen.findByTestId("plugin-config:row-refusal:meeting")).toHaveTextContent("마지막 업데이트 거부됨: update refused by host protocol");
    });
  });

  it("has every Doctor key in both catalogs", async () => {
    // A parity check cannot catch a key missing from both; this names them.
    const { en } = await import("../../../i18n/messages/en.js");
    const { ko } = await import("../../../i18n/messages/ko.js");
    const keys = [
      "pluginConfigTab.runtimeArmLabel",
      "pluginConfigTab.runtimeArmLine",
      "pluginConfigTab.armChild",
      "pluginConfigTab.confinementMacosSandbox",
      "pluginConfigTab.confinementLinuxBubblewrap",
      "pluginConfigTab.confinementWindowsMxc",
      "pluginConfigTab.confinementUnconfined",
      "pluginConfigTab.confinementNotSpawned",
      "pluginConfigTab.lastUpdateRefused",
      "pluginConfigTab.lastRestartRefused",
    ];
    for (const key of keys) {
      expect((en as Record<string, string>)[key], `en ${key}`).toEqual(expect.any(String));
      expect((ko as Record<string, string>)[key], `ko ${key}`).toEqual(expect.any(String));
      expect((en as Record<string, string>)[key]!.length, `en ${key}`).toBeGreaterThan(0);
      expect((ko as Record<string, string>)[key]!.length, `ko ${key}`).toBeGreaterThan(0);
    }
  });
});

it("discards local config and credential drafts when the installed build becomes active", async () => {
  const card = makePluginCard({
    id: "secret-extension",
    configSchema: { properties: { note: { type: "string" }, token: { type: "string", format: "secret" } } },
  });
  const localSource = "local:fixture-source";
  let source: "installed" | typeof localSource = localSource;
  let notifyRuntimeUpdated: () => void = () => { throw new Error("Runtime subscription missing"); };
  const setSecret = vi.fn(async () => ({ ok: true as const }));
  const get = vi.fn(async () => ({
    ok: true as const,
    sourceToken: source,
    schema: source === "installed"
      ? { properties: { note: { type: "string" }, token: { type: "string", format: "secret" }, installedOnly: { type: "string" } } }
      : card.configSchema,
    config: { note: source },
  }));
  setRendererApi({
    listPluginCards: async () => [{ ...card, description: source }],
    onPluginRuntimeUpdated: (callback: () => void) => {
      notifyRuntimeUpdated = callback;
      return () => undefined;
    },
  });
  Object.assign(window.ave, {
    pluginConfig: {
      get, set: vi.fn(), setSecret,
      listSecretKeys: async () => ({ ok: true as const, sourceToken: source, keys: source === "installed" ? ["token"] : [] }),
    },
  });
  render(<PluginConfigTab initialPluginId={card.id} />);
  const inputId = "pcfg:secret-extension:token:input";
  const saveId = "pcfg:secret-extension:token:save";
  fireEvent.change(await screen.findByDisplayValue(localSource), { target: { value: "local-note-draft" } });
  fireEvent.change(screen.getByTestId(inputId), { target: { value: "local-credential-draft" } });
  expect(screen.getByTestId(saveId)).toBeEnabled();
  await act(async () => {
    source = "installed";
    notifyRuntimeUpdated();
  });
  await screen.findByDisplayValue("installed");
  expect(document.getElementById("pcfg:secret-extension:installedOnly")).toBeEnabled();
  expect(screen.queryByDisplayValue("local-note-draft")).not.toBeInTheDocument();
  expect(screen.getByTestId(inputId)).toHaveValue("");
  expect(screen.getByTestId(saveId)).toBeDisabled();
  expect(setSecret).not.toHaveBeenCalled();

  fireEvent.change(screen.getByTestId(inputId), { target: { value: "new-installed-credential" } });
  fireEvent.click(screen.getByTestId(saveId));
  await waitFor(() => expect(setSecret).toHaveBeenCalledExactlyOnceWith(
    card.id, "installed", "token", "new-installed-credential",
  ));
});

it("localizes a stale-source refusal when a credential save races the Settings refresh", async () => {
  const { ko } = await import("../../../i18n/messages/ko.js");

  const card = makePluginCard({
    id: "secret-extension",
    configSchema: { properties: { token: { type: "string", format: "secret" } } },
  });
  const localSource = "local:fixture-source";
  let source: "installed" | typeof localSource = localSource;
  const setSecret = vi.fn(async () => ({
    ok: false as const, error: "plugin-config-source-changed", message: "Extension source changed before saving settings.",
  }));
  stubPluginCards(vi.fn(async () => [card]));
  Object.assign(window.ave, {
    pluginConfig: {
      get: async () => ({ ok: true as const, sourceToken: source, schema: card.configSchema ?? null, config: {} }),
      listSecretKeys: async () => ({ ok: true as const, sourceToken: source, keys: [] }),
      setSecret,
    },
  });
  render(<PluginConfigTab />);
  const inputId = "pcfg:secret-extension:token:input";
  await waitFor(() => expect(screen.getByTestId(inputId)).toBeEnabled());
  fireEvent.change(screen.getByTestId(inputId), { target: { value: "local-credential-draft" } });
  source = "installed";
  fireEvent.click(screen.getByTestId("pcfg:secret-extension:token:save"));
  await waitFor(() => expect(screen.getByTestId("plugin-config:banner")).toHaveTextContent(ko["pluginConfigTab.errorSourceChanged"]));
  expect(setSecret).toHaveBeenCalledExactlyOnceWith(card.id, localSource, "token", "local-credential-draft");
  await waitFor(() => expect(screen.getByTestId(inputId)).toHaveValue(""));
});
