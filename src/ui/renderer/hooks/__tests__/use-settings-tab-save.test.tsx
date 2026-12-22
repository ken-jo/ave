// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { Tabs, TabsContent, TabsTrigger, VerticalTabsList } from "../../../../components/ui/tabs.js";
import type { AveApi } from "../../types.js";
import { useSettingsTab } from "../use-settings-tab.js";

function fakeApi(stored: string | undefined, update: () => Promise<unknown> = async () => ({})) {
  const updateSettings = vi.fn(update);
  const listeners = new Set<(settings: unknown) => void>();
  const api = {
    getSettings: vi.fn(async () => ({ system: stored === undefined ? {} : { settingsTab: stored } })),
    updateSettings,
    onSettingsUpdated: (handler: (settings: unknown) => void) => {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
  } as unknown as AveApi;
  const broadcast = (settings: unknown) => { for (const listener of listeners) listener(settings); };
  return { api, updateSettings, broadcast };
}

async function hydrated(api: AveApi) {
  const hook = renderHook(() => useSettingsTab(api));
  await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
  await act(async () => {});
  return hook;
}

// The same wiring as SettingsContent: automatic activation on the wide layout reports the tab as it changes.
function Harness({ api }: { api: AveApi }) {
  const { settingsTab, setSettingsTab } = useSettingsTab(api);
  return (
    <Tabs orientation="vertical" activationMode="automatic" value={settingsTab} onValueChange={setSettingsTab}>
      <VerticalTabsList>
        <TabsTrigger value="appearance">Appearance</TabsTrigger>
        <TabsTrigger value="permissions">Permissions</TabsTrigger>
      </VerticalTabsList>
      <TabsContent value="appearance">appearance</TabsContent>
      <TabsContent value="permissions">permissions</TabsContent>
    </Tabs>
  );
}

describe("useSettingsTab persistence", () => {
  it("does not save a tab that is already stored", async () => {
    const { api, updateSettings } = fakeApi("appearance");
    const { result } = await hydrated(api);
    act(() => result.current.setSettingsTab("appearance"));
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("saves each real change once", async () => {
    const { api, updateSettings } = fakeApi("appearance");
    const { result } = await hydrated(api);
    act(() => {
      result.current.setSettingsTab("permissions");
      result.current.setSettingsTab("permissions");
    });
    act(() => result.current.setSettingsTab("appearance"));
    expect(updateSettings.mock.calls).toEqual([
      [{ system: { settingsTab: "permissions" } }],
      [{ system: { settingsTab: "appearance" } }],
    ]);
    expect(result.current.settingsTab).toBe("appearance");
  });

  it("saves the same tab again after a refused save", async () => {
    const { api, updateSettings } = fakeApi("appearance", async () => ({ ok: false, error: "refused" }));
    const { result } = await hydrated(api);
    await act(async () => result.current.setSettingsTab("permissions"));
    await act(async () => result.current.setSettingsTab("permissions"));
    expect(updateSettings).toHaveBeenCalledTimes(2);
  });

  it("re-sends a tab picked again while its save was in flight once that save is refused", async () => {
    let refuse!: (result: unknown) => void;
    const { api, updateSettings } = fakeApi("appearance", () => new Promise((resolve) => { refuse = resolve; }));
    const { result } = await hydrated(api);
    act(() => {
      result.current.setSettingsTab("permissions");
      result.current.setSettingsTab("permissions");
    });
    expect(updateSettings).toHaveBeenCalledTimes(1);
    await act(async () => refuse({ ok: false, error: "refused" }));
    expect(updateSettings.mock.calls).toEqual([
      [{ system: { settingsTab: "permissions" } }],
      [{ system: { settingsTab: "permissions" } }],
    ]);
    // The re-send is not itself re-sent when refused again.
    await act(async () => refuse({ ok: false, error: "refused" }));
    expect(updateSettings).toHaveBeenCalledTimes(2);
  });

  it("saves the tab this window last stored once another window changes it", async () => {
    const { api, updateSettings, broadcast } = fakeApi("appearance");
    const { result } = await hydrated(api);
    act(() => broadcast({ system: { settingsTab: "permissions" } }));
    act(() => result.current.setSettingsTab("appearance"));
    expect(updateSettings.mock.calls).toEqual([[{ system: { settingsTab: "appearance" } }]]);
  });

  it("sends one update for one click on a settings tab", async () => {
    const { api, updateSettings } = fakeApi("appearance");
    render(<Harness api={api} />);
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
    await act(async () => {});
    await userEvent.click(screen.getByText("Permissions"));
    expect(updateSettings.mock.calls).toEqual([[{ system: { settingsTab: "permissions" } }]]);
  });
});
