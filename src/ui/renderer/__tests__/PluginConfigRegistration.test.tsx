import "../../../../test/renderer/setup.js";
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { PluginConfigTab } from "../tabs/PluginConfigTab.js";
import { SettingsEditorProvider, useSettingsEditorControls } from "../context/SettingsEditorContext.js";
import { makeMockAveApi, makeMockAveNamespace } from "../../../../test/renderer/mock-ave-api.js";
import { makePluginCard } from "./support/plugin-card.js";
import { t } from "../../../i18n/runtime.js";
import { requiredFixture } from "../../../__tests__/support/required-fixture.js";
import type { PluginCardSummary } from "../types.js";

function Metadata() {
  const editor = useSettingsEditorControls();
  if (!editor) throw new Error("Settings editor provider missing");
  return <output data-testid="registered-plugin-settings">{JSON.stringify([...editor.controls.values()])}</output>;
}

function setup(cards: PluginCardSummary[], configs: Record<string, Record<string, unknown>>, storedKeys: Record<string, string[]> = {}) {
  const { api } = makeMockAveApi({ pluginCards: cards });
  const { ns } = makeMockAveNamespace();
  const pluginConfig = {
    get: vi.fn(async (id: string) => ({ ok: true as const, sourceToken: "installed" as const, schema: cards.find((card) => card.id === id)?.configSchema ?? null, config: structuredClone(configs[id] ?? {}) })),
    set: vi.fn(async (id: string, _sourceToken: string, config: Record<string, unknown>) => {
      configs[id] = structuredClone(config);
      return { ok: true as const, config: structuredClone(config) };
    }),
    listSecretKeys: vi.fn(async (id: string) => ({ ok: true as const, sourceToken: "installed" as const, keys: [...(storedKeys[id] ?? [])] })),
    setSecret: vi.fn(async (id: string, _sourceToken: string, key: string, value: string) => {
      const keys = new Set(storedKeys[id]);
      if (value === "") keys.delete(key); else keys.add(key);
      storedKeys[id] = [...keys];
      return { ok: true as const };
    }),
  };
  window.aveApi = api as never;
  window.ave = { ...ns, pluginConfig } as never;
  const tree = (reloadEpoch = 0) => <SettingsEditorProvider api={api as never} modifiedOnly={false} reloadEpoch={reloadEpoch}>
    <PluginConfigTab api={api as never} /><Metadata />
  </SettingsEditorProvider>;
  const result = render(tree());
  function action(id: string): HTMLButtonElement {
    const button = result.container.querySelector<HTMLButtonElement>(`[data-settings-actions="plugin-config-installed"] [data-setting-id="${id}"] button`);
    expect(button).toBeTruthy();
    if (!button) throw new Error(`Missing reset control: ${id}`);
    return button;
  }
  return { ...result, api, pluginConfig, action, reload: () => result.rerender(tree(1)) };
}

const CONFIG_PLUGIN = makePluginCard({ id: "settings-extension", name: "Settings extension", configSchema: {
  properties: {
    endpoint: { type: "string", default: "https://default.test" },
    note: { type: "string" },
    requiredToken: { type: "string", format: "secret" },
    optionalToken: { type: "string", format: "secret" },
  }, required: ["requiredToken"],
} });

const CONFIG_PLUGIN_TWO = makePluginCard({ id: "second-extension", name: "Second extension", configSchema: { properties: { note: { type: "string" } } } });

describe("plugin setting registration and owning reset adapters", () => {
  it("registers real controls and nonselected stored secrets without recording secret drafts", async () => {
    const other = makePluginCard({ id: "other-extension", configSchema: { properties: { token: { type: "string", format: "secret" } } } });
    const f = setup([CONFIG_PLUGIN, other], { "settings-extension": { endpoint: "https://custom.test", note: "saved" } },
      { "settings-extension": ["requiredToken", "optionalToken"], "other-extension": ["token"] });
    await waitFor(() => expect(f.action("pluginConfig.other-extension.token")).not.toBeDisabled());
    expect(f.container.querySelector('input[data-setting-id="pluginConfig.settings-extension.endpoint"]')).toBeTruthy();
    expect(f.container.querySelector('input[data-setting-id="pluginConfig.settings-extension.optionalToken"]')).toBeTruthy();
    expect(f.container.querySelector('[role="switch"][data-setting-id="plugins.settings-extension.enabled"]')).toBeTruthy();
    fireEvent.change(screen.getByTestId("pcfg:settings-extension:optionalToken:input"), { target: { value: "private-draft-must-not-be-indexed" } });
    expect(screen.getByTestId("registered-plugin-settings").textContent).not.toContain("private-draft-must-not-be-indexed");
    expect(screen.getByTestId("registered-plugin-settings").textContent).not.toContain("https://custom.test");
    expect(f.action("pluginConfig.settings-extension.requiredToken")).toBeDisabled();
    expect(f.api.updateSettings).not.toHaveBeenCalled();
  });

  it("resets an optional override by removing only its key from a freshly read config", async () => {
    const configs = { "settings-extension": { endpoint: "https://custom.test", note: "saved", keep: "before" } as Record<string, unknown> };
    const f = setup([CONFIG_PLUGIN], configs, { "settings-extension": ["requiredToken"] });
    await waitFor(() => expect(f.action("pluginConfig.settings-extension.note")).not.toBeDisabled());
    configs["settings-extension"].external = "new external value";
    fireEvent.click(f.action("pluginConfig.settings-extension.note"));
    await waitFor(() => expect(f.pluginConfig.set).toHaveBeenCalledWith("settings-extension", "installed", { endpoint: "https://custom.test", keep: "before", external: "new external value" }));
    await waitFor(() => expect(f.container.querySelector('input[data-setting-id="pluginConfig.settings-extension.note"]')).toHaveValue(""));
    expect(f.api.updateSettings).not.toHaveBeenCalled();
  });

  it("runs a reset after the running save, and a save after the running reset", async () => {
    const configs: Record<string, Record<string, unknown>> = { "settings-extension": { endpoint: "https://custom.test", note: "saved" } };
    const f = setup([CONFIG_PLUGIN], configs, { "settings-extension": ["requiredToken"] });
    await waitFor(() => expect(f.action("pluginConfig.settings-extension.note")).not.toBeDisabled());
    const answers: Array<() => void> = [];
    f.pluginConfig.set.mockImplementation((id, _sourceToken, config) => new Promise((resolve) => {
      answers.push(() => { configs[id] = structuredClone(config); resolve({ ok: true, config: structuredClone(config) }); });
    }));
    const endpoint = requiredFixture(document.getElementById("pcfg:settings-extension:endpoint"));
    const saveEndpoint = screen.getByTestId("pcfg:settings-extension:endpoint:save");
    fireEvent.change(endpoint, { target: { value: "https://new.test" } });
    fireEvent.click(saveEndpoint);
    fireEvent.click(f.action("pluginConfig.settings-extension.note"));
    await act(async () => answers[0]());
    await waitFor(() => expect(f.pluginConfig.set).toHaveBeenCalledTimes(2));
    expect(f.pluginConfig.set).toHaveBeenLastCalledWith("settings-extension", "installed", { endpoint: "https://new.test" });
    fireEvent.change(endpoint, { target: { value: "https://newer.test" } });
    expect(saveEndpoint).toBeDisabled();
    await act(async () => answers[1]());
    await waitFor(() => expect(saveEndpoint).toBeEnabled());
    fireEvent.click(saveEndpoint);
    expect(f.pluginConfig.set).toHaveBeenLastCalledWith("settings-extension", "installed", { endpoint: "https://newer.test" });
    await act(async () => answers[2]());
  });

  describe("while the options are read again", () => {
    const RAW_PLUGIN = makePluginCard({ id: "raw-extension", name: "Raw extension" });
    const TOGGLE_PLUGIN = makePluginCard({ id: "settings-extension", name: "Settings extension", configSchema: {
      properties: { notify: { type: "boolean", default: false }, note: { type: "string" } },
    } });
    /** Starts a re-read that stays open until the returned function answers it. */
    async function reread(f: ReturnType<typeof setup>) {
      const read = requiredFixture(f.pluginConfig.get.getMockImplementation());
      const before = f.pluginConfig.get.mock.calls.length;
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      f.pluginConfig.get.mockImplementation(async (id) => { await held; return read(id); });
      act(() => { for (const [listener] of vi.mocked(f.api.onPluginInstallResult).mock.calls) listener({ success: true } as never); });
      await waitFor(() => expect(f.pluginConfig.get.mock.calls.length).toBeGreaterThan(before));
      return async () => { f.pluginConfig.get.mockImplementation(read); await act(async () => { release(); await held; }); };
    }
    const option = () => requiredFixture(document.getElementById("pcfg:settings-extension:notify"));

    it("keeps the option enabled and focused, with other extensions on the page", async () => {
      const f = setup([TOGGLE_PLUGIN, CONFIG_PLUGIN_TWO], { "settings-extension": {}, "second-extension": { note: "x" } }, {});
      await waitFor(() => expect(option().matches(":disabled")).toBe(false));
      option().focus();
      const answer = await reread(f);
      expect(option().matches(":disabled")).toBe(false);
      await answer();
      expect(document.activeElement).toBe(option());
    });

    it("saves a change after the read, on top of what it brought", async () => {
      const configs: Record<string, Record<string, unknown>> = { "settings-extension": { note: "old" } };
      const f = setup([TOGGLE_PLUGIN], configs, {});
      await waitFor(() => expect(option().matches(":disabled")).toBe(false));
      const answer = await reread(f);
      fireEvent.click(option());
      expect(f.pluginConfig.set).not.toHaveBeenCalled();
      configs["settings-extension"] = { note: "from another window" };
      await answer();
      await waitFor(() => expect(f.pluginConfig.set).toHaveBeenCalledExactlyOnceWith("settings-extension", "installed", { notify: true, note: "from another window" }));
      expect(option().getAttribute("aria-checked")).toBe("true");
    });

    it("does not save a change when the extension now comes from another source, and says so", async () => {
      const f = setup([TOGGLE_PLUGIN], { "settings-extension": {} }, {});
      await waitFor(() => expect(option().matches(":disabled")).toBe(false));
      const read = requiredFixture(f.pluginConfig.get.getMockImplementation());
      f.pluginConfig.get.mockImplementation(async (id) => ({ ...await read(id), sourceToken: "local:other" as never }));
      const answer = await reread(f);
      fireEvent.click(option());
      await answer();
      expect(await screen.findByText(t("pluginConfigTab.errorSourceChanged"))).toBeTruthy();
      expect(f.pluginConfig.set).not.toHaveBeenCalled();
      expect(option().getAttribute("aria-checked")).toBe("false");
    });

    it("keeps an unsaved edit of the raw list", async () => {
      const configs: Record<string, Record<string, unknown>> = { "raw-extension": { one: "1", two: "2" } };
      const f = setup([RAW_PLUGIN], configs, {});
      const field = await screen.findByDisplayValue("1");
      fireEvent.change(field, { target: { value: "edited" } });
      const answer = await reread(f);
      configs["raw-extension"] = { one: "1", two: "changed elsewhere" };
      await answer();
      expect(await screen.findByDisplayValue("changed elsewhere")).toBeTruthy();
      expect(screen.getByDisplayValue("edited")).toBeTruthy();
    });
  });

  it("keeps what is typed into another row of the raw list while a save runs", async () => {
    const configs: Record<string, Record<string, unknown>> = { "raw-extension": { one: "1", two: "2" } };
    const f = setup([makePluginCard({ id: "raw-extension", name: "Raw extension" })], configs, {});
    let answer = () => {};
    f.pluginConfig.set.mockImplementation((id, _sourceToken, config) => new Promise((resolve) => {
      answer = () => { configs[id] = structuredClone(config); resolve({ ok: true, config: structuredClone(config) }); };
    }));
    fireEvent.change(await screen.findByDisplayValue("1"), { target: { value: "saved" } });
    const save = screen.getByRole("button", { name: t("pluginConfigTab.saveButton") });
    fireEvent.click(save);
    await waitFor(() => expect(f.pluginConfig.set).toHaveBeenCalledOnce());
    fireEvent.change(screen.getByDisplayValue("2"), { target: { value: "typed meanwhile" } });
    await act(async () => answer());
    await waitFor(() => expect(save).toBeEnabled());
    expect(screen.getByDisplayValue("saved")).toBeTruthy();
    expect(screen.getByDisplayValue("typed meanwhile")).toBeTruthy();
    fireEvent.click(save);
    await waitFor(() => expect(f.pluginConfig.set).toHaveBeenLastCalledWith("raw-extension", "installed", { one: "saved", two: "typed meanwhile" }));
    await act(async () => answer());
  });

  it("clears an optional secret through its secret writer and rechecks presence while preserving required secrets", async () => {
    const f = setup([CONFIG_PLUGIN], { "settings-extension": {} }, { "settings-extension": ["requiredToken", "optionalToken"] });
    await waitFor(() => expect(f.action("pluginConfig.settings-extension.optionalToken")).not.toBeDisabled());
    expect(f.action("pluginConfig.settings-extension.requiredToken")).toBeDisabled();
    fireEvent.click(f.action("pluginConfig.settings-extension.optionalToken"));
    await waitFor(() => expect(f.pluginConfig.setSecret).toHaveBeenCalledExactlyOnceWith("settings-extension", "installed", "optionalToken", ""));
    await waitFor(() => expect(f.action("pluginConfig.settings-extension.optionalToken")).toBeDisabled());
    await waitFor(() => expect(f.pluginConfig.listSecretKeys.mock.calls.length).toBeGreaterThan(1));
    expect(f.pluginConfig.set).not.toHaveBeenCalled();
    expect(f.api.updateSettings).not.toHaveBeenCalled();
  });

  it("reports nonselected presence read failure and reloads it through the editor retry epoch", async () => {
    const other = makePluginCard({ id: "other-extension", configSchema: { properties: { token: { type: "string", format: "secret" } } } });
    const f = setup([CONFIG_PLUGIN, other], {}, { "settings-extension": ["requiredToken"], "other-extension": ["token"] });
    f.pluginConfig.listSecretKeys.mockImplementation(async (id) => {
      if (id === "other-extension") throw new Error("presence unavailable");
      return { ok: true, sourceToken: "installed" as const, keys: ["requiredToken"] };
    });
    await waitFor(() => expect(screen.getByTestId("registered-plugin-settings").textContent).toContain('"loadError"'));
    expect(f.action("pluginConfig.other-extension.token")).toBeDisabled();
    f.pluginConfig.listSecretKeys.mockImplementation(async (id) => ({ ok: true, sourceToken: "installed" as const, keys: id === "other-extension" ? ["token"] : ["requiredToken"] }));
    f.reload();
    await waitFor(() => expect(f.action("pluginConfig.other-extension.token")).not.toBeDisabled());
  });
});
