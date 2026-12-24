import "../../../../test/renderer/setup.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, configure, render, renderHook, waitFor } from "@testing-library/react";
import { deferred } from "../../../__tests__/support/deferred.js";
import { DEFAULT_APPEARANCE } from "../../../shared/appearance-settings.js";
import { ThemeProvider } from "../theme/ThemeProvider.js";
import { AppearanceTab } from "../tabs/AppearanceTab.js";
import { ensureInstalledContent, fontFaceCss, resetInstalledContentForTests, useInstalledContent, useMarketplaceContentRecovery } from "../installed-content.js";
import { makeMockAveApi } from "../../../../test/renderer/mock-ave-api.js";
import { isLocale, setLocale } from "../../../i18n/index.js";
import type { InstalledContentApi, InstalledContentResult, InstalledContentView } from "../../../shared/installed-content.js";

configure({ asyncUtilTimeout: 5000 });

const view = (patch: Partial<InstalledContentView> = {}): InstalledContentView => ({ fonts: [], routineTemplates: [], broken: [], ...patch });

function bridge(content: InstalledContentView): InstalledContentApi {
  return {
    installed: vi.fn(async () => ({ ok: true as const, content })),
    onChanged: () => () => {},
  };
}

beforeEach(() => {
  resetInstalledContentForTests();
});

afterEach(() => {
  cleanup();
  resetInstalledContentForTests();
  setLocale("en");
  const root = document.documentElement;
  root.removeAttribute("data-theme-bundle");
  root.removeAttribute("data-shell");
  root.style.cssText = "";
  delete (window as unknown as Record<string, unknown>).aveApi;
});

describe("marketplace changes", () => {
  it.each([[], ["provider:fixture-router"]])("tells a held inventory apart from named withheld packages (named: %s)", async (...named) => {
    const { result } = renderHook(useMarketplaceContentRecovery);
    expect(result.current).toBeUndefined();
    await act(async () => {
      await ensureInstalledContent({ installedContent: bridge(view({ marketplaceRecoveryPackages: named, marketplaceInventoryHeld: true })) });
    });
    expect(result.current).toBe("inventory");
  });

  it.each([
    [["provider:fixture-router"], "packages"],
    [["provider:fixture-router", "agent-plugin:notes"], "unsettled"],
  ])("tells whether every withheld package can be settled (%j)", async (named, expected) => {
    const { result } = renderHook(useMarketplaceContentRecovery);
    await act(async () => {
      await ensureInstalledContent({ installedContent: bridge(view({ marketplaceRecoveryPackages: named, marketplaceRepairPackages: ["provider:fixture-router"] })) });
    });
    expect(result.current).toBe(expected);
  });

  it("keeps the newer repair view when an older IPC response arrives last", async () => {
    const { result } = renderHook(useMarketplaceContentRecovery);
    const api = bridge(view());
    const old = deferred<InstalledContentResult>();
    let changed = () => {};
    api.onChanged = (listener) => { changed = listener; return () => {}; };
    vi.mocked(api.installed).mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce({ ok: true, content: view({ marketplaceRecoveryPackages: ["provider:fixture-router"], marketplaceRepairPackages: ["provider:fixture-router"] }) });
    const opening = ensureInstalledContent({ installedContent: api });
    await act(async () => { changed(); });
    expect(result.current).toBe("packages");
    await act(async () => {
      old.resolve({ ok: true, content: view() });
      await opening;
    });
    expect(result.current).toBe("packages");
  });

  it("reads the installed content again when the marketplace catalog changes", async () => {
    const api = bridge(view());
    let changed: () => void = () => undefined;
    const off = vi.fn();
    await ensureInstalledContent({ installedContent: api, gitMarketplace: { onCatalogChanged: (listener) => ((changed = listener), off) } });
    expect(isLocale("fr")).toBe(false);

    vi.mocked(api.installed).mockResolvedValue({ ok: true, content: view({ broken: [{ kind: "skill", name: "review", problem: "changed bytes" }] }) });
    changed();
    await waitFor(() => expect(api.installed).toHaveBeenCalledTimes(2));
    expect(isLocale("fr")).toBe(false);

    resetInstalledContentForTests();
    expect(off).toHaveBeenCalledTimes(1);
  });

  it("reloads installed templates when extension contributions change", async () => {
    const api = bridge(view());
    let changed: () => void = () => undefined;
    const off = vi.fn();
    await ensureInstalledContent({ installedContent: api, onPersonaPromptsUpdated: (listener) => ((changed = listener), off) });
    vi.mocked(api.installed).mockResolvedValue({ ok: true, content: view({ routineTemplates: [{
      id: "daily", title: "Daily review", description: "Review", trigger: "shutdown",
      execution: "notification-only", notificationTitle: "Review", packageName: "sampleportal",
      version: "1.0.0", sourceKind: "extension",
    }] }) });
    changed();
    await waitFor(() => expect(api.installed).toHaveBeenCalledTimes(2));
    resetInstalledContentForTests();
    expect(off).toHaveBeenCalledTimes(1);
  });
});

describe("installed fonts", () => {
  it("declares @font-face rules only for ave-content font URLs", () => {
    const css = fontFaceCss([
      {
        name: "harbor-sans",
        family: "Harbor Sans",
        stack: "\"ave-font-harbor-sans\", system-ui",
        faces: [
          { url: "ave-content://t0123456789abcdef0123456789abcdef/font/harbor-sans/files/HarborSans.woff2", format: "woff2", weight: "100 900", style: "normal" },
          { url: "https://evil.example/x.woff2", format: "woff2", weight: "400", style: "normal" },
        ],
        sourceId: "acme",
        version: "1.0.0",
      },
    ]);
    expect(css).toBe(
      '@font-face { font-family: "ave-font-harbor-sans"; src: url("ave-content://t0123456789abcdef0123456789abcdef/font/harbor-sans/files/HarborSans.woff2") format("woff2"); font-weight: 100 900; font-style: normal; font-display: swap; }',
    );
  });
});

describe("appearance pickers list installed items", () => {
  it("lists installed fonts alongside compiled language options", async () => {
    const { api } = makeMockAveApi({ settings: { appearance: { ...DEFAULT_APPEARANCE } } });
    api.installedContent = bridge(view({
      fonts: [{ name: "harbor-sans", family: "Harbor Sans", stack: "\"ave-font-harbor-sans\", system-ui", faces: [], sourceId: "acme", version: "1.0.0" }],
    })) as never;
    (window as unknown as { aveApi: unknown }).aveApi = api;
    const { queryByTestId, getByText } = render(
      <ThemeProvider api={api as never}><AppearanceTab /></ThemeProvider>,
    );
    await act(async () => {
      await ensureInstalledContent(api as never);
    });
    expect(queryByTestId("language-option-fr")).toBeNull();
    expect(getByText("Harbor Sans")).toBeTruthy();
  });
});


it("validates component diagnostics and refreshes them on installed state changes", async () => {
  const { result } = renderHook(useInstalledContent);
  const diagnostic = { packageName: "fixture-kit", subject: "mcp.json#bad", stage: "discovery",
    reason: "invalid-server", severity: "warning" } as const;
  const api = bridge(view({ mcpDiagnostics: [diagnostic] }));
  let changed = () => {};
  api.onChanged = listener => { changed = listener; return () => {}; };
  await act(async () => { await ensureInstalledContent({ installedContent: api }); });
  expect(result.current.mcpDiagnostics).toEqual([diagnostic]);
  for (const invalid of [
    { ...diagnostic, subject: "https://example.test/private?secret=probe" },
    { ...diagnostic, reason: "connection_failed" },
    { ...diagnostic, raw: "private probe" },
  ]) {
    vi.mocked(api.installed).mockResolvedValueOnce({ ok: true, content: view({ mcpDiagnostics: [invalid] as never }) });
    await act(async () => { changed(); });
    expect(result.current.mcpDiagnostics).toEqual([diagnostic]);
  }
  vi.mocked(api.installed).mockResolvedValueOnce({ ok: true, content: view({ mcpDiagnostics: [] }) });
  await act(async () => { changed(); });
  expect(result.current.mcpDiagnostics).toEqual([]);
});
