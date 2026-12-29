import "../../../../../test/renderer/setup.js";
import { assert, describe, expect, it, vi } from "vitest";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { DEFAULT_SETTINGS } from "../../../../data/settings-defaults.js";
import { requiredFixture } from "../../../../__tests__/support/required-fixture.js";
import { makeMockAveApi, makeMockAveNamespace } from "../../../../../test/renderer/mock-ave-api.js";
import { SettingsControlActions, SettingsEditorFieldset, SettingsEditorProvider, useAppSettingsControls, useSettingsControls } from "../SettingsEditorContext.js";

function RegisteredActions({ section }: { section: string }) { useAppSettingsControls([section]); return <SettingsControlActions section={section} />; }

function setup(section: string, settings: typeof DEFAULT_SETTINGS) {
  const { api } = makeMockAveApi({ settings });
  api.getSettingsDefaults.mockResolvedValue(structuredClone(DEFAULT_SETTINGS));
  const { ns } = makeMockAveNamespace();
  window.ave = ns as never;
  const rendered = render(<SettingsEditorProvider api={api as never} modifiedOnly><RegisteredActions section={section} /></SettingsEditorProvider>);
  return { ...rendered, api, ns };
}

describe("modified settings actions", () => {
  it("groups only the winning registration and restores the earlier owner on unmount", async () => {
    const { api } = makeMockAveApi({ settings: structuredClone(DEFAULT_SETTINGS) });
    api.getSettingsDefaults.mockResolvedValue(structuredClone(DEFAULT_SETTINGS));
    function Owner({ section }: { section: string }) {
      useSettingsControls([{ id: "chat.autoCompact", label: section, section, modified: true }]);
      return <SettingsControlActions section={section} />;
    }
    const view = (second: boolean) => (
      <SettingsEditorProvider api={api as never} modifiedOnly>
        <Owner section="original" />
        {second && <Owner section="replacement" />}
      </SettingsEditorProvider>
    );
    const { container, rerender } = render(view(true));
    const owner = () => container.querySelector("[data-settings-actions]")?.getAttribute("data-settings-actions");
    await waitFor(() => expect(owner()).toBe("replacement"));
    expect(container.querySelectorAll("[data-setting-id]")).toHaveLength(1);
    rerender(view(false));
    await waitFor(() => expect(owner()).toBe("original"));
    expect(container.querySelector("[data-setting-id]")?.getAttribute("data-setting-modified")).toBe("true");
  });

  it("resets only the selected setting to its canonical default", async () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.chat.autoCompact = false;
    const { container, api } = setup("chat-optimization", settings);
    const reset = await waitFor(() => {
      const button = container.querySelector<HTMLButtonElement>('[data-setting-id="chat.autoCompact"] button');
      assert(button); return button;
    });
    fireEvent.click(reset);
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledWith({ chat: { autoCompact: DEFAULT_SETTINGS.chat.autoCompact } }));
    await waitFor(() => expect(container.querySelector('[data-setting-id="chat.autoCompact"]')).toBeNull());
  });

  it("keeps a security reset on the permission write boundary", async () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    requiredFixture(settings.features).osToolSandbox = !requiredFixture(DEFAULT_SETTINGS.features).osToolSandbox;
    const { container, api, ns } = setup("permissions-os-sandbox", settings);
    ns.permission.updateSecuritySettings.mockResolvedValue(structuredClone(DEFAULT_SETTINGS));
    const reset = await waitFor(() => {
      const button = container.querySelector<HTMLButtonElement>('[data-setting-id="features.osToolSandbox"] button');
      assert(button); return button;
    });
    fireEvent.click(reset);
    await waitFor(() => expect(ns.permission.updateSecuritySettings).toHaveBeenCalledWith({ features: { osToolSandbox: requiredFixture(DEFAULT_SETTINGS.features).osToolSandbox } }));
    expect(api.updateSettings).not.toHaveBeenCalled();
  });

  it("resets enclosing repository access through the security settings boundary", async () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    requiredFixture(settings.features).includeEnclosingRepository = false;
    const { container, api, ns } = setup("permissions-os-sandbox", settings);
    ns.permission.updateSecuritySettings.mockResolvedValue(structuredClone(DEFAULT_SETTINGS));
    const reset = await waitFor(() => {
      const button = container.querySelector<HTMLButtonElement>('[data-setting-id="features.includeEnclosingRepository"] button');
      assert(button); return button;
    });
    fireEvent.click(reset);
    await waitFor(() => expect(ns.permission.updateSecuritySettings).toHaveBeenCalledWith({ features: { includeEnclosingRepository: true } }));
    expect(api.updateSettings).not.toHaveBeenCalled();
  });

  it("keeps the modified marker and a visible error when persistence is refused", async () => {
    const settings = structuredClone(DEFAULT_SETTINGS); settings.chat.autoCompact = false;
    const { container, api, findByRole } = setup("chat-optimization", settings);
    api.updateSettings.mockResolvedValue({ ok: false, error: "invalid-input" });
    const button = await waitFor(() => { const candidate = container.querySelector<HTMLButtonElement>('[data-setting-id="chat.autoCompact"] button'); assert(candidate); return candidate; });
    fireEvent.click(button);
    expect(await findByRole("alert")).toBeTruthy();
    expect(container.querySelector('[data-setting-modified="true"]')).toBeTruthy();
  });
  it("copies the selected setting id without saving", async () => {
    const settings = structuredClone(DEFAULT_SETTINGS); settings.chat.autoCompact = false;
    const { container, api } = setup("chat-optimization", settings);
    const writeText = vi.fn(async (_text: string) => undefined);
    const previous = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      const button = await waitFor(() => { const candidate = container.querySelectorAll<HTMLButtonElement>('[data-setting-id="chat.autoCompact"] button')[1]; assert(candidate); return candidate; });
      fireEvent.click(button);
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("chat.autoCompact"));
      expect(api.updateSettings).not.toHaveBeenCalled();
    } finally { if (previous) Object.defineProperty(navigator, "clipboard", previous); else Reflect.deleteProperty(navigator, "clipboard"); }
  });
});

describe("settings editor lock", () => {
  it("disables only the controls inside its fieldset until settings and defaults load", async () => {
    const { api } = makeMockAveApi({ settings: structuredClone(DEFAULT_SETTINGS) });
    let releaseDefaults: (value: typeof DEFAULT_SETTINGS) => void = () => {};
    api.getSettingsDefaults.mockReturnValue(new Promise((resolve) => { releaseDefaults = resolve; }));
    window.ave = makeMockAveNamespace().ns as never;
    const view = render(<SettingsEditorProvider api={api as never} modifiedOnly={false}>
      <input aria-label="outside" />
      <SettingsEditorFieldset><input aria-label="inside" /></SettingsEditorFieldset>
    </SettingsEditorProvider>);
    expect(view.getByRole("textbox", { name: "inside" })).toBeDisabled();
    expect(view.getByRole("textbox", { name: "outside" })).not.toBeDisabled();
    releaseDefaults(structuredClone(DEFAULT_SETTINGS));
    await waitFor(() => expect(view.getByRole("textbox", { name: "inside" })).not.toBeDisabled());
  });
});
