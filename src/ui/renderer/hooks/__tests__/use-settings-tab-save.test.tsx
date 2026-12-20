// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Tabs, TabsContent, TabsTrigger, VerticalTabsList } from "../../../../components/ui/tabs.js";
import type { AveApi } from "../../types.js";
import { useSettingsTab } from "../use-settings-tab.js";

function fakeApi(stored: string | undefined, update: () => Promise<unknown> = async () => ({})) {
  const updateSettings = vi.fn(update);
  const api = {
    getSettings: vi.fn(async () => ({ system: stored === undefined ? {} : { settingsTab: stored } })),
    updateSettings,
  } as unknown as AveApi;
  return { api, updateSettings };
}

async function hydrated(api: AveApi) {
  const hook = renderHook(() => useSettingsTab(api));
  await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
  await act(async () => {});
  return hook;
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

  it("sends one update for one click on a settings tab", async () => {
    const { api, updateSettings } = fakeApi("appearance");
    function Harness() {
      const { settingsTab, setSettingsTab } = useSettingsTab(api);
      // The same wiring as SettingsContent: automatic activation on the wide layout reports the tab as it changes.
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
    render(<Harness />);
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
    await act(async () => {});
    await userEvent.click(screen.getByText("Permissions"));
    expect(updateSettings.mock.calls).toEqual([[{ system: { settingsTab: "permissions" } }]]);
  });
});
