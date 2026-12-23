// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { requiredFixture } from "../../../../__tests__/support/required-fixture.js";
import { t } from "../../../../i18n/runtime.js";
import { MAX_PINNED_MODELS, subscriptionModelPin } from "../../../../shared/pinned-models.js";
import type { ModelProviderTab, UnifiedModelOption } from "../../utils/model-options.js";
import { ModelPickerList, type ModelPickerListProps } from "../ModelPickerList.js";

function apiOption(providerId: string, modelId: string, providerLabel: string): UnifiedModelOption {
  return { value: `api:${providerId}::${modelId}`, providerId: `api:${providerId}`, providerLabel, vendorLabel: providerLabel, modelId, pin: modelId };
}
const PLAN_MODEL: UnifiedModelOption = {
  value: "codex::plan-large", providerId: "codex", providerLabel: "OpenAI · ChatGPT", vendorLabel: "OpenAI · ChatGPT",
  modelId: "Plan Large", pin: subscriptionModelPin("codex", "plan-large"),
};
const OPTIONS = [
  apiOption("claude", "alpha-1", "Claude"), apiOption("claude", "alpha-2", "Claude"),
  PLAN_MODEL,
  apiOption("openai", "beta-1", "OpenAI"), apiOption("openai", "alpha-lookalike", "OpenAI"),
];
const TABS: ModelProviderTab[] = [
  { id: "api:claude", label: "Claude", kind: "API key" },
  { id: "codex", label: "OpenAI", kind: "ChatGPT subscription" },
  { id: "api:openai", label: "OpenAI", kind: "API key" },
  { id: "kimi-code", label: "Kimi", kind: "Subscription", problem: "not-connected" },
];

function renderList(overrides: Partial<ModelPickerListProps> = {}) {
  const onPick = vi.fn();
  const onTogglePin = vi.fn();
  const onOpenProvider = vi.fn();
  const props = { options: OPTIONS, tabs: TABS, value: "api:openai::beta-1", onPick, onTogglePin, onOpenProvider, ...overrides };
  const view = render(<ModelPickerList {...props} />);
  return { ...view, onPick, onTogglePin, onOpenProvider, update: (next: Partial<ModelPickerListProps>) => view.rerender(<ModelPickerList {...props} {...next} />) };
}
const tab = (id: string) => screen.getByTestId(`model-picker-tab:${id}`);
const shown = () => screen.queryAllByRole("option").map((option) => option.getAttribute("data-model-value"));
const option = (value: string) => requiredFixture(screen.getAllByRole("option").find((element) => element.getAttribute("data-model-value") === value));

describe("model picker tabs", () => {
  it("lists the favorites tab first, then one tab per provider, each showing only its own models", () => {
    renderList();
    const column = screen.getByRole("tablist");
    expect(column).toHaveAttribute("aria-orientation", "vertical");
    const names = within(column).getAllByRole("tab").map((element) => element.getAttribute("aria-label") ?? element.textContent);
    expect(names).toEqual([t("modelPicker.favorites"), "ClaudeAPI key", "OpenAIChatGPT subscription", "OpenAIAPI key", "KimiSubscription"]);
    fireEvent.click(tab("api:claude"));
    expect(shown()).toEqual(["api:claude::alpha-1", "api:claude::alpha-2"]);
    expect(screen.getByRole("tabpanel")).toHaveAccessibleName(/Claude/);
    fireEvent.click(tab("codex"));
    expect(shown()).toEqual([PLAN_MODEL.value]);
  });

  it("opens on the current model's provider without favorites, and on the favorites when there are some", () => {
    const { unmount } = renderList();
    expect(tab("api:openai")).toHaveAttribute("aria-selected", "true");
    expect(option("api:openai::beta-1")).toHaveAttribute("aria-selected", "true");
    unmount();
    renderList({ pinned: ["alpha-2"] });
    expect(tab("favorites")).toHaveAttribute("aria-selected", "true");
  });

  it.each([
    ["a pointer", (star: HTMLElement) => userEvent.click(star)],
    ["a click no pointer or key made", async (star: HTMLElement) => { act(() => star.click()); }],
  ])("follows late answers until the user acts with %s, then keeps the open tab", async (_how, activate) => {
    const { update } = renderList({ options: [], tabs: TABS.slice(1), pinned: ["beta-1"] });
    update({ options: OPTIONS, pinned: ["beta-1"] });
    expect(tab("favorites")).toHaveAttribute("aria-selected", "true");
    update({ options: OPTIONS, pinned: [] });
    await activate(screen.getByTestId("model-picker-star:api:openai::beta-1"));
    update({ options: OPTIONS, pinned: ["beta-1"], tabs: TABS });
    expect(tab("api:openai")).toHaveAttribute("aria-selected", "true");
  });

  it("says who is billed once per provider, and leaves it out of the favorites", () => {
    const billed = OPTIONS.map((each): UnifiedModelOption => ({
      ...each, billingRoute: each === PLAN_MODEL ? { kind: "subscription", provider: "codex" } : { kind: "api-key" },
    }));
    renderList({ options: billed, detailed: true, pinned: ["alpha-1"] });
    expect(screen.queryByText(t("modelBilling.apiKey"))).toBeNull();
    fireEvent.click(tab("api:claude"));
    expect(shown()).toHaveLength(2);
    expect(screen.getAllByText(t("modelBilling.apiKey"))).toHaveLength(1);
    expect(screen.getByRole("group", { name: "Claude · API key" })).toHaveAccessibleDescription(t("modelBilling.apiKey"));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "alpha" } });
    expect(shown()).toHaveLength(3);
    expect(screen.getAllByText(t("modelBilling.apiKey"))).toHaveLength(2);
  });

  it("keeps an unconnected provider's tab and offers to connect it", () => {
    const { onOpenProvider } = renderList();
    fireEvent.click(tab("kimi-code"));
    expect(shown()).toEqual([]);
    expect(screen.getByTestId("model-picker-problem")).toHaveTextContent(t("modelPicker.notConnected", { provider: "Kimi · Subscription" }));
    fireEvent.click(screen.getByRole("button", { name: t("modelPicker.connect") }));
    expect(onOpenProvider).toHaveBeenCalledWith("kimi-code");
  });
});

describe("model picker favorites", () => {
  it("lists API and subscription favorites together, in the order they were added, each with its provider", () => {
    renderList({ pinned: [subscriptionModelPin("codex", "plan-large"), "gone-from-every-provider", "alpha-1"] });
    expect(shown()).toEqual([PLAN_MODEL.value, "api:claude::alpha-1"]);
    expect(option(PLAN_MODEL.value)).toHaveTextContent("OpenAI · ChatGPT subscription");
    expect(option("api:claude::alpha-1")).toHaveTextContent("Claude · API key");
  });

  it("toggles a star without picking the model", async () => {
    const user = userEvent.setup();
    const { onPick, onTogglePin } = renderList({ pinned: ["beta-1"] });
    fireEvent.click(tab("api:openai"));
    const star = screen.getByRole("button", { name: t("modelPicker.favoriteOf", { model: "beta-1" }) });
    expect(star).toHaveAttribute("aria-pressed", "true");
    await user.click(star);
    star.focus();
    await user.keyboard("[Enter]");
    expect(onTogglePin).toHaveBeenCalledTimes(2);
    expect(onTogglePin).toHaveBeenCalledWith(OPTIONS[3]);
    expect(onPick).not.toHaveBeenCalled();
  });

  it("moves focus to the next favorite before the unstarred row leaves", () => {
    const { onTogglePin } = renderList({ pinned: ["alpha-1", "alpha-2"] });
    fireEvent.click(screen.getByTestId("model-picker-star:api:claude::alpha-1"));
    expect(onTogglePin).toHaveBeenCalledWith(OPTIONS[0]);
    expect(option("api:claude::alpha-2")).toHaveFocus();
  });

  it("says when no more favorites fit instead of dropping the new one", () => {
    const full = Array.from({ length: MAX_PINNED_MODELS }, (_, index) => `other-${index}`);
    const { onTogglePin, update } = renderList({ pinned: full });
    fireEvent.click(screen.getByTestId("model-picker-star:api:openai::beta-1"));
    // Favorites nothing offers now stay stored without using up the room.
    expect(onTogglePin).toHaveBeenCalledOnce();
    onTogglePin.mockClear();
    update({ pinned: full, options: [...OPTIONS, ...full.map((id) => apiOption("claude", id, "Claude"))] });
    fireEvent.click(screen.getByTestId("model-picker-star:api:openai::beta-1"));
    expect(onTogglePin).not.toHaveBeenCalled();
    expect(screen.getByTestId("llm-tab:model-search-status")).toHaveTextContent(t("modelPicker.favoritesFull", { count: MAX_PINNED_MODELS }));
  });
});

describe("model picker roles", () => {
  it("gives the stars a group of their own, so the list owns nothing but options", () => {
    renderList({ pinned: ["beta-1"] });
    fireEvent.click(tab("api:claude"));
    const stars = ["alpha-1", "alpha-2"].map((id) => screen.getByTestId(`model-picker-star:api:claude::${id}`));
    const owner = screen.getByRole("group", { name: t("modelPicker.favorites") });
    expect(owner.getAttribute("aria-owns")?.split(" ")).toEqual(stars.map((star) => star.id));
    expect(screen.getByRole("listbox")).not.toContainElement(owner);
  });
});

describe("model picker search", () => {
  it("covers every provider whatever tab is open, grouped by provider, and a tab ends it", () => {
    renderList();
    const search = screen.getByRole("searchbox");
    fireEvent.change(search, { target: { value: "alpha" } });
    expect(shown()).toEqual(["api:claude::alpha-1", "api:claude::alpha-2", "api:openai::alpha-lookalike"]);
    expect(within(screen.getByRole("group", { name: "OpenAI · API key" })).getAllByRole("option")).toHaveLength(1);
    expect(screen.queryByRole("tab", { selected: true })).toBeNull();
    fireEvent.change(search, { target: { value: "chatgpt" } });
    expect(shown()).toEqual([PLAN_MODEL.value]);
    fireEvent.change(search, { target: { value: "no-such-model" } });
    expect(screen.getByTestId("llm-tab:model-no-results")).toBeInTheDocument();
    fireEvent.click(tab("api:claude"));
    expect(search).toHaveValue("");
    expect(shown()).toEqual(["api:claude::alpha-1", "api:claude::alpha-2"]);
  });

  it("picks the first match on Enter, but nothing while no search is typed or text is being composed", () => {
    const { onPick } = renderList();
    const search = screen.getByRole("searchbox");
    fireEvent.keyDown(search, { key: "Enter" });
    fireEvent.change(search, { target: { value: "alpha" } });
    fireEvent.keyDown(search, { key: "Enter", isComposing: true });
    expect(onPick).not.toHaveBeenCalled();
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onPick).toHaveBeenCalledExactlyOnceWith("api:claude::alpha-1");
  });
});

describe("model picker keyboard", () => {
  it("moves in the column with up and down, into the models with right, and back with left", async () => {
    const user = userEvent.setup();
    const { onPick } = renderList();
    act(() => tab("api:openai").focus());
    await user.keyboard("[ArrowUp][ArrowUp]");
    expect(tab("api:claude")).toHaveFocus();
    expect(tab("api:claude")).toHaveAttribute("aria-selected", "true");
    await user.keyboard("[ArrowRight]");
    expect(option("api:claude::alpha-1")).toHaveFocus();
    await user.keyboard("[ArrowDown]");
    expect(option("api:claude::alpha-2")).toHaveFocus();
    await user.keyboard("[ArrowLeft]");
    expect(tab("api:claude")).toHaveFocus();
    await user.keyboard("[ArrowRight]");
    expect(option("api:claude::alpha-2")).toHaveFocus();
    await user.keyboard("[Enter]");
    expect(onPick).toHaveBeenCalledExactlyOnceWith("api:claude::alpha-2");
  });

  it("goes from the search to the models with down, and to the connect button of an unconnected provider with right", async () => {
    const user = userEvent.setup();
    renderList();
    await user.click(screen.getByRole("searchbox"));
    await user.keyboard("[ArrowDown]");
    expect(option("api:openai::beta-1")).toHaveFocus();
    fireEvent.click(tab("kimi-code"));
    act(() => tab("kimi-code").focus());
    await user.keyboard("[ArrowRight]");
    expect(screen.getByTestId("model-picker-connect")).toHaveFocus();
    await user.keyboard("[ArrowLeft]");
    expect(tab("kimi-code")).toHaveFocus();
  });

  it("takes no second pick while one is on its way", () => {
    const { onPick } = renderList({ pendingValue: "api:openai::beta-1" });
    fireEvent.click(option("api:openai::alpha-lookalike"));
    expect(onPick).not.toHaveBeenCalled();
  });
});

describe("a list that picks for a job", () => {
  const JOB_OPTIONS: UnifiedModelOption[] = [
    { ...apiOption("claude", "talker", "Claude"), kinds: ["chat"] },
    { ...apiOption("openai", "vectors", "OpenAI"), kinds: ["embedding"] },
    { ...apiOption("openai", "judge", "OpenAI"), kinds: ["decision"] },
    { ...apiOption("openai", "watcher", "OpenAI"), kinds: ["chat", "guard"] },
    apiOption("openai", "my-merge", "OpenAI"),
    { ...PLAN_MODEL, kinds: ["chat"], blocked: "not here" },
  ];
  const LOCAL = { value: "local::", label: "On this computer" };
  const list = (overrides: Partial<ModelPickerListProps> = {}) =>
    renderList({ options: JOB_OPTIONS, job: "embedding", value: LOCAL.value, leadingOption: LOCAL, ...overrides });
  const group = (name: string) => screen.queryByRole("group", { name });

  it("opens where something fits, with unstated kinds under their own heading and the rest left out", () => {
    list();
    expect(tab("api:openai")).toHaveAttribute("aria-selected", "true");
    expect(shown()).toEqual([LOCAL.value, "api:openai::vectors", "api:openai::my-merge"]);
    expect(group(t("modelPicker.kindUnknown"))).toHaveTextContent("my-merge");
  });

  it("adds the other kinds on request, each named, and they can be picked", () => {
    const { onPick } = list();
    fireEvent.click(screen.getByRole("switch", { name: t("modelPicker.showAll") }));
    expect(group(t("modelPicker.kindOther"))).toHaveTextContent(`judge${t("modelPicker.kindDecision")}watcher${t("modelPicker.kindGuard")}`);
    fireEvent.click(option("api:openai::judge"));
    expect(onPick).toHaveBeenCalledWith("api:openai::judge");
  });

  it("finds every model by name, and Enter takes the first that fits", () => {
    const { onPick } = list({ options: [{ ...apiOption("claude", "e-talker", "Claude"), kinds: ["chat"] }, { ...apiOption("openai", "e-vectors", "OpenAI"), kinds: ["embedding"] }] });
    const search = screen.getByRole("searchbox");
    fireEvent.change(search, { target: { value: "e-" } });
    expect(option("api:claude::e-talker")).toHaveTextContent(t("modelPicker.kindChat"));
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onPick).toHaveBeenCalledWith("api:openai::e-vectors");
  });

  it("keeps the model in use listed although its kind does not fit", () => {
    list({ value: "api:openai::judge" });
    expect(option("api:openai::judge")).toHaveAttribute("aria-selected", "true");
  });

  it("says when a provider or the favorites hold nothing for the job, and offers to connect one", () => {
    const { onOpenProvider } = list({ pinned: ["talker"] });
    fireEvent.click(tab("api:claude"));
    expect(screen.getByTestId("model-picker-nothing-fits")).toHaveTextContent(t("modelPicker.noFittingModel"));
    fireEvent.click(screen.getByRole("button", { name: t("modelPicker.connectProvider") }));
    expect(onOpenProvider).toHaveBeenCalledWith();
    fireEvent.click(tab("favorites"));
    expect(screen.getByTestId("model-picker-nothing-fits")).toHaveTextContent(t("modelPicker.noFittingFavorite"));
  });

  it("announces that nothing fits in the region that announced the loading", () => {
    const chatOnly = JOB_OPTIONS.filter((entry) => entry.providerId === "api:claude");
    const { update } = list({ options: chatOnly, tabs: [{ id: "api:claude", label: "Claude", loading: true }] });
    const region = screen.getByText(t("modelPicker.loading")).closest('[role="status"]');
    update({ options: chatOnly, tabs: [{ id: "api:claude", label: "Claude" }] });
    expect(region).toBeInTheDocument();
    expect(region).toHaveTextContent(t("modelPicker.noFittingModel"));
  });

  it.each<[string, UnifiedModelOption]>([
    ["only models of another kind", requiredFixture(JOB_OPTIONS[0])],
    ["only a model the row cannot save", { ...apiOption("claude", "unstated", "Claude"), blocked: "not here" }],
  ])("says that the model list failed where the provider has %s", (_what, only) => {
    const { onOpenProvider } = list({ options: [only], tabs: [{ id: "api:claude", label: "Claude", listFailed: true }] });
    expect(screen.queryByTestId("model-picker-nothing-fits")).toBeNull();
    expect(screen.getByTestId("model-picker-problem").closest('[role="status"]')).toHaveTextContent(t("llmTab.chatCatalogueFailed"));
    expect(screen.queryByRole("button", { name: t("modelPicker.connectProvider") })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: t("modelPicker.openProvider") }));
    expect(onOpenProvider).toHaveBeenCalledWith("api:claude");
  });

  it.each(["chat", undefined] as const)("leaves the reason on each blocked model to speak for a failed list where the job is %s", (job) => {
    const blocked = { ...apiOption("claude", "talker", "Claude"), blocked: "not here" };
    list({ job, options: [blocked], tabs: [{ id: "api:claude", label: "Claude", listFailed: true }] });
    expect(option(blocked.value)).toHaveTextContent("not here");
    expect(screen.queryByTestId("model-picker-problem")).toBeNull();
  });

  it("does not mention a failed list while the provider still has a model to pick", () => {
    list({ tabs: [{ id: "api:openai", label: "OpenAI", listFailed: true }] });
    expect(shown()).toContain("api:openai::vectors");
    expect(screen.queryByTestId("model-picker-problem")).toBeNull();
  });

  it("shows a model the row cannot save with the reason, by pointer and by key", () => {
    const { onPick } = list({ job: "chat" });
    fireEvent.click(tab("codex"));
    expect(option(PLAN_MODEL.value)).toHaveAttribute("aria-disabled", "true");
    expect(option(PLAN_MODEL.value)).toHaveTextContent("not here");
    fireEvent.click(option(PLAN_MODEL.value));
    fireEvent.keyDown(option(PLAN_MODEL.value), { key: "Enter" });
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "plan" } });
    fireEvent.keyDown(screen.getByRole("searchbox"), { key: "Enter" });
    expect(onPick).not.toHaveBeenCalled();
  });

  it("treats every model alike, without a switch, where no job is named", () => {
    renderList({ options: JOB_OPTIONS, value: "" });
    fireEvent.click(tab("api:openai"));
    expect(shown()).toHaveLength(4);
    expect(screen.queryByRole("switch")).toBeNull();
    expect(group(t("modelPicker.kindUnknown"))).toBeNull();
  });
});
