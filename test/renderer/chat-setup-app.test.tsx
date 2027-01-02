// The whole window: what the composer says is missing, and where its chip leads.
import "./setup.js";
import { fireEvent, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { t } from "../../src/i18n/runtime.js";
import type { ActiveChatModel } from "../../src/shared/active-chat-model.js";
import { fakeMarketplace, entry } from "../../src/ui/renderer/tabs/git-marketplace/__tests__/fixtures.js";
import { fakeAppSettings } from "./fake-app-settings.js";
import { renderApp } from "./render-app.js";

type Missing = Extract<ActiveChatModel, { kind: "none" }>["reason"];

async function openWindow(reason: Missing, hasApiKey = false) {
  const settings = { ...fakeAppSettings(), activeChatModel: reason === "settings-not-read"
    ? { kind: "none" as const, reason, path: UNREAD } : { kind: "none" as const, reason } };
  const app = await renderApp({ settings, hasApiKey });
  const find = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const field = () => app.container.querySelector("textarea") as HTMLTextAreaElement;
  const box = () => field().placeholder;
  const enter = (text: string) => {
    fireEvent.change(field(), { target: { value: text } });
    fireEvent.keyDown(field(), { key: "Enter", code: "Enter" });
  };
  return { ...app, find, field, box, enter };
}

const UNREAD = "/home/example/.ave/config/ave-settings.json";

describe("what the composer says is missing", () => {
  it("says the provider is withheld and why, and opens the installed providers", async () => {
    const { api, find, box } = await openWindow("provider-withheld");
    const withheld = { state: { state: "unavailable" as const } };
    const fake = fakeMarketplace({ entries: [entry(null, "provider", "example-gateway", withheld), entry(null, "skill", "proofread", withheld)] });
    Object.assign(api, { gitMarketplace: fake.market, gitRuntime: fake.gitRuntime });

    await waitFor(() => expect(find("composer-provider-withheld-chip")?.textContent).toBe(t("chatView.providerWithheldTitle")));
    expect(box()).toBe(t("chatView.providerWithheldTitle"));
    expect(find("iab-status-model")?.textContent).toBe(t("chatView.providerWithheldTitle"));
    fireEvent.click(find("composer-provider-withheld-chip") as HTMLElement);
    await waitFor(() => expect(find("composer-api-key-popover")?.textContent).toContain(t("gitMarketplace.state.withheld")));
    const check = find("composer-api-key-chip:marketplace") as HTMLElement;
    expect(check.textContent).toBe(t("chatView.checkInMarketplaceButton"));
    fireEvent.click(check);
    await waitFor(() => expect(find("git-marketplace:installed")?.getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(find("git-marketplace:card:unbound:provider:example-gateway")).not.toBeNull());
    expect(find("git-marketplace:card:unbound:skill:proofread")).toBeNull();
  });

  it.each([["the selected provider has no key", false], ["the selected provider has a key", true]])(
    "asks for a model in the placeholder and the model cell, with no chip repeating it, when %s", async (_label, hasApiKey) => {
      const { find, box } = await openWindow("no-model-selected", hasApiKey);
      await waitFor(() => expect(box()).toBe(t("composerPlaceholder.modelMissing")));
      expect(find("composer-model-needed-chip")).toBeNull();
      expect(find("iab-status-model")?.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(find("iab-status-model") as HTMLElement);
      await waitFor(() => expect(find("iab-status-model")?.getAttribute("aria-expanded")).toBe("true"));
    });

  it.each([["has no key", false], ["has a key", true]])(
    "Enter leads where the model cell or the chip leads and keeps the text when the provider %s", async (_label, hasApiKey) => {
      const model = await openWindow("no-model-selected", hasApiKey);
      await waitFor(() => expect(model.box()).toBe(t("composerPlaceholder.modelMissing")));
      model.enter("Keep this.");
      await waitFor(() => expect(model.find("iab-status-model")?.getAttribute("aria-expanded")).toBe("true"));
      expect(model.field().value).toBe("Keep this.");
      expect(model.api.chatSend).not.toHaveBeenCalled();
      model.unmount();

      const withheld = await openWindow("provider-withheld", hasApiKey);
      await waitFor(() => expect(withheld.find("composer-provider-withheld-chip")).not.toBeNull());
      withheld.enter("Keep this too.");
      await waitFor(() => expect(withheld.find("git-marketplace:installed")?.getAttribute("aria-selected")).toBe("true"));
      expect(withheld.field().value).toBe("Keep this too.");
      expect(withheld.api.chatSend).not.toHaveBeenCalled();
    });

  it.each([
    ["provider-withheld", "composer-provider-withheld-chip", "composer-api-key-chip:marketplace"],
    ["no-connected-provider", "composer-api-key-chip", "composer-api-key-chip:marketplace"],
    ["no-connected-provider", "composer-api-key-chip", "composer-api-key-chip:settings"],
  ] as const)("closes the chip's popover before it leaves (%s, %s, %s)", async (reason, chip, button) => {
    const { find } = await openWindow(reason);
    await waitFor(() => expect(find(chip)).not.toBeNull());
    const trigger = find(chip) as HTMLElement;
    fireEvent.click(trigger);
    await waitFor(() => expect(find(button)).not.toBeNull());
    const pressed = find(button) as HTMLElement;
    pressed.focus();
    fireEvent.click(pressed);
    await waitFor(() => expect(find("composer-api-key-popover")).toBeNull());
    expect(document.activeElement).not.toBe(trigger);
  });

  it("names the settings file that cannot be read, and nothing the person would have to set up", async () => {
    const { api, find, field, box, enter } = await openWindow("settings-not-read");
    await waitFor(() => expect(find("settings-not-read")?.textContent).toBe(t("be_conversationLoop.settingsNotRead", { path: UNREAD })));
    expect(box()).toBe(t("homePrivacy.settingsNotReadTitle"));
    expect(find("iab-status-model")?.textContent).toBe(t("homePrivacy.settingsNotReadTitle"));
    expect(find("iab-status-model-setup")).toBeNull();
    expect(find("composer-api-key-chip-slot")).toBeNull();
    enter("Keep this.");
    expect(field().value).toBe("Keep this.");
    expect(api.chatSend).not.toHaveBeenCalled();
  });

  it("asks for a key where a key is what is missing", async () => {
    const { find, box } = await openWindow("no-connected-provider");
    await waitFor(() => expect(find("composer-api-key-chip")?.textContent).toBe(t("chatView.noApiKeyTitle")));
    expect(box()).toBe(t("composerPlaceholder.apiKeyMissing"));
  });
});
