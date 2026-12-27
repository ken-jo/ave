// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { StrictMode } from "react";
import { act, render, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { requiredFixture } from "../../../../__tests__/support/required-fixture.js";
import { NotificationHistoryContext } from "../../context/NotificationHistoryContext.js";
import { createNotificationHistory } from "../../notification-history.js";
import type { PluginCardSummary } from "../../types.js";
import { announceBackgroundWorkAllowed, BackgroundWorkNotices } from "../BackgroundWorkNotices.js";

const work = { networkHosts: ["api.example.test"], networkReason: null, alerts: [], suggestions: [], llm: false, workers: false };

function mount(plugins: Record<string, { active?: boolean; declared?: boolean; approved?: boolean; unpinned?: boolean; onlyNew?: boolean; fails?: boolean }>) {
  const getPluginBackgroundEffects = vi.fn(async (pluginId: string) => {
    const plugin = requiredFixture(plugins[pluginId]);
    if (plugin.fails) throw new Error("host unavailable");
    return {
      ok: true, pluginId, name: `Plugin ${pluginId}`, reviewSha256: plugin.unpinned ? null : "a".repeat(64),
      declared: plugin.declared !== false, approved: plugin.approved === true, work, allowedWork: plugin.onlyNew ? work : null,
    };
  });
  Object.defineProperty(window, "aveApi", { value: { getPluginBackgroundEffects }, writable: true, configurable: true });
  const history = createNotificationHistory();
  const onOpenPluginSettings = vi.fn();
  const cards = () => Object.entries(plugins).map(([id, plugin]) => ({ id, active: plugin.active !== false }) as unknown as PluginCardSummary);
  const view = () => <StrictMode><NotificationHistoryContext.Provider value={history}>
    <BackgroundWorkNotices cards={cards()} onOpenPluginSettings={onOpenPluginSettings} />
  </NotificationHistoryContext.Provider></StrictMode>;
  const { rerender } = render(view());
  return { history, onOpenPluginSettings, getPluginBackgroundEffects, refresh: () => rerender(view()), ids: () => history.getSnapshot().map(({ id }) => id).sort() };
}

it("keeps one inbox entry for each running extension nobody allowed, and opens its settings", async () => {
  const inbox = mount({ waiting: {}, allowed: { approved: true }, quiet: { declared: false }, off: { active: false }, broken: { fails: true }, loose: { unpinned: true }, updated: { onlyNew: true } });
  await waitFor(() => expect(inbox.ids()).toEqual(["background-work:loose", "background-work:updated", "background-work:waiting"]));
  const entry = requiredFixture(inbox.history.getSnapshot().find(({ id }) => id === "background-work:waiting"));
  expect(entry).toMatchObject({ severity: "warning", read: false, message: "'Plugin waiting' 익스텐션이 스스로 하는 일을 아직 허용하지 않았습니다. 허용하기 전에는 그 일을 하지 않습니다." });
  expect(inbox.history.getSnapshot().find(({ id }) => id === "background-work:loose")?.message).toContain("마켓플레이스에서 다시 설치");
  expect(inbox.history.getSnapshot().find(({ id }) => id === "background-work:updated")?.message)
    .toBe("'Plugin updated' 익스텐션에 새로 추가된 작업을 아직 허용하지 않았습니다. 허용하기 전에는 그 작업만 하지 않습니다.");
  expect(inbox.getPluginBackgroundEffects).not.toHaveBeenCalledWith("off");
  act(() => requiredFixture(entry.actions?.[0]).run());
  expect(inbox.onOpenPluginSettings).toHaveBeenCalledExactlyOnceWith("waiting");
});

it("takes the entry away once the work is allowed or the extension stops, and leaves a cleared one cleared", async () => {
  const plugins: Parameters<typeof mount>[0] = { first: { onlyNew: true }, second: {}, third: {} };
  const inbox = mount(plugins);
  await waitFor(() => expect(inbox.ids()).toHaveLength(3));
  act(() => inbox.history.clear("background-work:third"));
  plugins.first = { approved: true };
  await act(async () => announceBackgroundWorkAllowed());
  await waitFor(() => expect(inbox.ids()).toEqual(["background-work:second"]));
  plugins.second = { active: false };
  inbox.refresh();
  await waitFor(() => expect(inbox.ids()).toEqual([]));
});
