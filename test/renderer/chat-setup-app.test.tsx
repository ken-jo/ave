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
  const settings = { ...fakeAppSettings(), activeChatModel: { kind: "none" as const, reason } };
  const app = await renderApp({ getSettings: async () => settings, hasApiKey });
  const find = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const box = () => (app.container.querySelector("textarea") as HTMLTextAreaElement).placeholder;
  return { ...app, find, box };
}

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
    "asks for a model, and the chip opens the model list, when %s", async (_label, hasApiKey) => {
      const { find, box } = await openWindow("no-model-selected", hasApiKey);
      await waitFor(() => expect(find("composer-model-needed-chip")?.textContent).toBe(t("chatView.modelNeededTitle")));
      expect(box()).toBe(t("composerPlaceholder.modelMissing"));
      expect(find("iab-status-model")?.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(find("composer-model-needed-chip") as HTMLElement);
      await waitFor(() => expect(find("iab-status-model")?.getAttribute("aria-expanded")).toBe("true"));
    });

  it("asks for a key where a key is what is missing", async () => {
    const { find, box } = await openWindow("no-connected-provider");
    await waitFor(() => expect(find("composer-api-key-chip")?.textContent).toBe(t("chatView.noApiKeyTitle")));
    expect(box()).toBe(t("composerPlaceholder.apiKeyMissing"));
  });
});
