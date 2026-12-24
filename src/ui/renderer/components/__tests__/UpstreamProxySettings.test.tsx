// @vitest-environment jsdom
import "../../../../../test/renderer/setup.ts";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { makeMockAveApi } from "../../../../../test/renderer/mock-ave-api.js";
import { getLocale, setLocale, t } from "../../../../i18n/runtime.js";
import { ProxyTab } from "../../tabs/ProxyTab.js";
import { ProxyWidenedNotice, PROXY_NOTICE_ID } from "../ProxyWidenedNotice.js";
import { UpstreamProxySettings } from "../permissions/UpstreamProxySettings.js";
import { NotificationHistoryContext } from "../../context/NotificationHistoryContext.js";
import { createNotificationHistory } from "../../notification-history.js";
import { handleSettingsSectionRequests } from "../../utils/app-shell-requests.js";
import { DEFAULT_UPSTREAM_PROXY, type UpstreamProxyPatch, type UpstreamProxySettings as ProxySettings, type UpstreamProxyView } from "../../../../shared/upstream-proxy.js";

function view(settings: Partial<ProxySettings> = {}, overrides: Partial<UpstreamProxyView> = {}): UpstreamProxyView {
  return {
    settings: { ...DEFAULT_UPSTREAM_PROXY, ...settings },
    hasCredentials: false,
    diagnostic: { url: "https://example.com/", source: "system", routes: [{ kind: "http", endpoint: "proxy.test:8080" }, { kind: "direct" }], skipped: [] },
    ...overrides,
  };
}
const MANUAL = { mode: "manual", manualUrl: "http://proxy.test:3128", bypass: ".lan" } as const;
const field = (id: string) => screen.getByTestId<HTMLInputElement>(`proxy-${id}`);
const type = (id: string, value: string) => fireEvent.change(field(id), { target: { value } });

let previousLocale: ReturnType<typeof getLocale>;
beforeEach(() => { previousLocale = getLocale(); setLocale("en"); });
afterEach(() => { setLocale(previousLocale); });

async function mountPage(initial: UpstreamProxyView, answer: (patch: UpstreamProxyPatch) => unknown = (patch) => ({ ok: true, view: { ...initial, settings: { ...initial.settings, mode: patch.mode ?? initial.settings.mode } } })) {
  const writer = vi.fn(async (patch: UpstreamProxyPatch) => answer(patch));
  const history = createNotificationHistory();
  render(<NotificationHistoryContext.Provider value={history}><ProxyTab reader={async () => initial} writer={writer} /></NotificationHistoryContext.Provider>);
  await waitFor(() => expect(screen.getByTestId("proxy-mode-system").hasAttribute("disabled")).toBe(false));
  return { writer, history };
}

describe("the proxy page", () => {
  it("shows the route in use while it follows the computer", async () => {
    await mountPage(view());
    expect(screen.getByTestId("proxy-route").textContent).toContain("Current route: PROXY proxy.test:8080; direct connection");
    expect(screen.queryByTestId("proxy-manual")).toBeNull();
    // What the setting does not cover is named on the page.
    for (const exception of ["proxyTab.remoteAgents", "proxyTab.browserFetch"]) expect(screen.getByText(t(exception))).toBeTruthy();
  });

  it("waits for an address before it switches to manual, then saves everything in one step", async () => {
    const { writer } = await mountPage(view());
    fireEvent.click(screen.getByTestId("proxy-mode-manual"));
    expect(writer).not.toHaveBeenCalled();
    type("address", " http://proxy.test "); type("port", "3128"); type("username", "alice"); type("password", "s3cret"); type("exceptions", ".lan");
    fireEvent.click(screen.getByTestId("proxy-save"));
    await waitFor(() => expect(screen.getByTestId("proxy-message").textContent).toBe(t("proxyTab.saved")));
    expect(writer).toHaveBeenCalledExactlyOnceWith({ mode: "manual", manualUrl: "http://proxy.test:3128", bypass: ".lan", username: "alice", password: "s3cret" });
    // Nothing keeps the password once it is saved.
    expect(document.body.innerHTML).not.toContain("s3cret");
    expect(field("password").value).toBe("");
  });

  it("shows a stored password only as stored and leaves it out of a save", async () => {
    const { writer } = await mountPage(view(MANUAL, { hasCredentials: true, username: "alice" }));
    expect([field("address").value, field("port").value, field("username").value, field("password").value]).toEqual(["http://proxy.test", "3128", "alice", ""]);
    expect(field("password").placeholder).toBe("Saved");
    fireEvent.click(screen.getByTestId("proxy-save"));
    await waitFor(() => expect(writer).toHaveBeenCalledWith({ mode: "manual", manualUrl: "http://proxy.test:3128", bypass: ".lan", username: "alice" }));
    await waitFor(() => expect(screen.getByTestId("proxy-clear-password").hasAttribute("disabled")).toBe(false));
    fireEvent.click(screen.getByTestId("proxy-clear-password"));
    await waitFor(() => expect(writer).toHaveBeenLastCalledWith({ clearCredentials: true }));
  });

  it("keeps what was entered when the proxy refuses the password", async () => {
    await mountPage(view(MANUAL), () => ({ ok: false, error: "proxy-password-rejected", message: "refused" }));
    type("username", "alice"); type("password", "typo");
    fireEvent.click(screen.getByTestId("proxy-save"));
    await waitFor(() => expect(screen.getByTestId("proxy-error").textContent).toBe(t("formatIpcError.proxyPasswordRejected")));
    expect(field("password").value).toBe("typo");
    expect(screen.queryByTestId("proxy-message")).toBeNull();
  });

  it.each([
    ["ok", "proxyTab.checkOk"], ["blocked", "proxyTab.checkBlocked"], ["unreachable", "proxyTab.checkUnreachable"],
    ["password-needed", "proxyTab.checkPasswordNeeded"], ["password-rejected", "proxyTab.checkPasswordRejected"],
  ])("tells the outcome of a check: %s", async (check, key) => {
    const { writer } = await mountPage(view(MANUAL), () => ({ ok: true, check, view: view(MANUAL) }));
    fireEvent.click(screen.getByTestId("proxy-check"));
    await waitFor(() => expect(screen.getByTestId("proxy-message").textContent).toBe(t(key)));
    expect(writer).toHaveBeenCalledExactlyOnceWith({ manualUrl: "http://proxy.test:3128", bypass: ".lan", username: "", checkOnly: true });
  });

  it("keeps the form open when the proxy refuses the stored password on the switch to manual", async () => {
    const stored = view({ ...MANUAL, mode: "system" }, { hasCredentials: true, username: "alice" });
    const { writer } = await mountPage(stored, (patch) => (patch.password
      ? { ok: true, view: { ...stored, settings: { ...stored.settings, mode: "manual" } } }
      : { ok: false, error: "proxy-password-rejected" }));
    fireEvent.click(screen.getByTestId("proxy-mode-manual"));
    await waitFor(() => expect(screen.getByTestId("proxy-error").textContent).not.toBe(""));
    expect(writer).toHaveBeenCalledExactlyOnceWith({ mode: "manual" });
    expect(screen.getByTestId("proxy-mode-manual").getAttribute("aria-checked")).toBe("true");
    type("password", "new");
    fireEvent.click(screen.getByTestId("proxy-save"));
    await waitFor(() => expect(writer).toHaveBeenLastCalledWith(expect.objectContaining({ mode: "manual", password: "new" })));
    await waitFor(() => expect(screen.getByTestId("proxy-message").textContent).toBe(t("proxyTab.saved")));
  });

  it("says that a refused password is held back until a check succeeds", async () => {
    await mountPage(view(MANUAL, { hasCredentials: true, username: "alice", passwordHeldBack: true }), () => ({ ok: true, check: "ok", view: view(MANUAL, { hasCredentials: true, username: "alice" }) }));
    expect(screen.getByTestId("proxy-held-back").textContent).toBe(t("proxyTab.heldBack"));
    fireEvent.click(screen.getByTestId("proxy-check"));
    await waitFor(() => expect(screen.getByTestId("proxy-message").textContent).toBe(t("proxyTab.checkOk")));
    expect(screen.queryByTestId("proxy-held-back")).toBeNull();
  });

  it("does not claim a save when the answer has no view", async () => {
    await mountPage(view(MANUAL), () => ({ ok: true }));
    fireEvent.click(screen.getByTestId("proxy-save"));
    await waitFor(() => expect(screen.getByTestId("proxy-error")).toBeTruthy());
    expect(screen.queryByTestId("proxy-message")).toBeNull();
  });

  it("tells a person whose proxy or \"off\" covered only the sandbox, and marks it as seen", async () => {
    const { writer } = await mountPage(view({ widenedFrom: "off" }));
    await waitFor(() => expect(writer).toHaveBeenCalledExactlyOnceWith({ acknowledgeWidened: true }));
    expect(screen.getByTestId("proxy-widened").textContent).toBe(`${t("proxyTab.widened")} ${t("proxyTab.widenedOff")}`);
  });
});

describe("the inbox notice about the wider proxy", () => {
  async function mountNotice(widenedFrom: ProxySettings["widenedFrom"]) {
    const { api } = makeMockAveApi();
    const set = vi.fn(async (_patch: UpstreamProxyPatch) => ({ ok: true as const, view: view() }));
    window.ave = { ...api, permission: { ...api.permission, upstreamProxyGet: async () => view({ widenedFrom }), upstreamProxySet: set } } as unknown as typeof window.ave;
    const history = createNotificationHistory();
    render(<NotificationHistoryContext.Provider value={history}><ProxyWidenedNotice /></NotificationHistoryContext.Provider>);
    await act(async () => { await Promise.resolve(); });
    return { set, history, notice: () => history.getSnapshot().find(({ id }) => id === PROXY_NOTICE_ID) };
  }

  it("says nothing to anybody else", async () => {
    expect((await mountNotice(null)).notice()).toBeUndefined();
  });

  it.each([["manual", false], ["off", true]] as const)("for a stored %s, stays until it is cleared", async (from, namesOff) => {
    const { set, history, notice } = await mountNotice(from);
    expect(notice()?.message.includes(t("proxyTab.widenedOff"))).toBe(namesOff);
    expect(set).not.toHaveBeenCalled();
    act(() => history.clear(PROXY_NOTICE_ID));
    expect(set).toHaveBeenCalledExactlyOnceWith({ acknowledgeWidened: true });
    expect(notice()).toBeUndefined();
  });

  it("opens the page", async () => {
    const opened = vi.fn();
    const stop = handleSettingsSectionRequests(opened);
    const { notice } = await mountNotice("manual");
    act(() => { void notice()?.actions?.[0]?.run(); });
    stop();
    expect(opened).toHaveBeenCalledWith({ tab: "proxy", section: "proxy-connection" });
  });
});

describe("the proxy in the sandbox section", () => {
  it("toggles the resolves-names opt-in, shows a refusal from main, and leads to the page", async () => {
    const writer = vi.fn(async (_patch: UpstreamProxyPatch): Promise<unknown> => ({ ok: false, error: "upstream-proxy-settings-main-owned", message: "no" }));
    const opened = vi.fn();
    const stop = handleSettingsSectionRequests(opened);
    render(<UpstreamProxySettings reader={async () => view()} writer={writer} />);
    const box = screen.getByTestId("upstream-proxy-resolves-names");
    await waitFor(() => expect(box.hasAttribute("disabled")).toBe(false));
    fireEvent.click(box);
    await waitFor(() => expect(screen.getByTestId("upstream-proxy-error").textContent).toBe(t("formatIpcError.upstreamProxySettingsMainOwned")));
    expect(writer).toHaveBeenCalledExactlyOnceWith({ resolvesNames: true });
    fireEvent.click(screen.getByTestId("upstream-proxy-open-page"));
    stop();
    expect(opened).toHaveBeenCalledWith({ tab: "proxy", section: "proxy-connection" });
  });
});
