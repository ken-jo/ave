import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, Star } from "lucide-react";
import { Button } from "../../../components/ui/button.js";
import { Input } from "../../../components/ui/input.js";
import { Loader } from "../../../components/ui/loader.js";
import { Switch } from "../../../components/ui/switch.js";
import { cn } from "../../../lib/utils.js";
import { useTranslation } from "../../../i18n/react.js";
import {
  OPENAI_COMPATIBLE_VENDOR_PRESETS,
  isLLMVendor,
  isOpenAICompatiblePresetVendor,
} from "../../../shared/llm-vendor-defaults.js";
import { isOpenRouterFreeModel } from "../../../shared/openrouter-free-models.js";
import { MAX_PINNED_MODELS, MAX_STORED_PINNED_MODELS } from "../../../shared/pinned-models.js";
import { saysSafeguardsRemoved, type OfferedModel } from "../../../shared/local-models.js";
import type { ModelKind } from "../../../shared/model-kind.js";
import { getApi } from "../api-client.js";
import { getVendorOption } from "../constants.js";
import { modelBillingDisclosure } from "../utils/model-billing.js";
import {
  API_PROVIDER_PREFIX,
  CHAT_BLOCKER_MESSAGE_KEYS,
  favoriteModelOptions,
  normalizeProviderSearch,
  optionFit,
  parseUnifiedValue,
  type ModelProviderTab,
  type UnifiedModelOption,
} from "../utils/model-options.js";
import { useKnownWithoutSafeguards, useLocalModels } from "../hooks/use-local-models.js";
import { LocalModelPanel, OfferedModels } from "./LocalModelDownloads.js";
import { ModelSelectItemContent } from "./ModelSelectItemContent.js";
import { SafeguardsRemoved } from "./SafeguardsRemoved.js";

const LOCAL_PROVIDER_ID = `${API_PROVIDER_PREFIX}ollama`;

function upstreamModelProvider(
  modelId: string,
  providerId: string,
  providerLabel: string,
  otherLabel: string,
): { id: string; label: string } {
  const presetId = providerId.startsWith(API_PROVIDER_PREFIX)
    ? providerId.slice(API_PROVIDER_PREFIX.length) : "";
  if (!isOpenAICompatiblePresetVendor(presetId)
    || !OPENAI_COMPATIBLE_VENDOR_PRESETS[presetId].upstreamPrefixedModelIds) {
    return { id: "", label: providerLabel };
  }
  const slash = modelId.indexOf("/");
  // OpenRouter's `~vendor/...-latest` aliases belong in the vendor's own group.
  const id = slash > 0 ? modelId.slice(0, slash).replace(/^~/, "") : "";
  const vendorId = id === "anthropic" ? "claude" : id === "google" ? "gemini" : id;
  const readableId = id.replace(/[-_]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
  return {
    id,
    label: isLLMVendor(vendorId) ? getVendorOption(vendorId).label : readableId || otherLabel,
  };
}

const FAVORITES_TAB = "favorites";

export const KIND_LABEL_KEYS: Readonly<Record<ModelKind, string>> = {
  chat: "modelPicker.kindChat",
  decision: "modelPicker.kindDecision",
  embedding: "modelPicker.kindEmbedding",
  guard: "modelPicker.kindGuard",
};

interface IndexedOption {
  option: UnifiedModelOption;
  upstream: { id: string; label: string };
  free: boolean;
  searchText: string;
}

interface OptionGroup {
  id: string;
  /** Null when the options belong to the provider itself. */
  label: string | null;
  items: UnifiedModelOption[];
}

/** One provider's options under their upstream vendors, the unprefixed ones last. */
function upstreamGroups(items: readonly IndexedOption[], providerLabel: string): OptionGroup[] {
  const groups = new Map<string, OptionGroup & { unprefixed: boolean }>();
  for (const { option, upstream } of items) {
    let group = groups.get(upstream.label);
    if (!group) {
      group = { id: upstream.label, label: upstream.label === providerLabel ? null : upstream.label, items: [], unprefixed: false };
      groups.set(upstream.label, group);
    }
    group.unprefixed ||= upstream.id === "";
    group.items.push(option);
  }
  return [...groups.values()].sort((a, b) => Number(a.unprefixed) - Number(b.unprefixed) || a.id.localeCompare(b.id));
}

/** One provider's options for a job: what fits, what no source describes, then the models of another kind. */
function kindGroups(
  items: readonly IndexedOption[], providerLabel: string, job: ModelKind, labels: { unknown: string; other: string },
): OptionGroup[] {
  const of = (fit: ReturnType<typeof optionFit>) => items.filter(({ option }) => optionFit(job, option) === fit);
  const flat = (id: string, label: string, members: readonly IndexedOption[]): OptionGroup[] =>
    members.length > 0 ? [{ id, label, items: members.map(({ option }) => option) }] : [];
  return [
    ...upstreamGroups(of("yes"), providerLabel),
    ...flat("kind-unknown", labels.unknown, of("unknown")),
    ...flat("kind-other", labels.other, of("no")),
  ];
}

function providerName(tab: ModelProviderTab): string {
  return tab.kind ? `${tab.label} · ${tab.kind}` : tab.label;
}

function OptionSection({ label, providerId, describedBy, children }: {
  label: string; providerId?: string; describedBy?: string | undefined; children: ReactNode;
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a listbox owns its options through role="group"; a fieldset is no child of a listbox.
    <div role="group" aria-label={label} aria-describedby={describedBy} data-model-provider={providerId}>{children}</div>
  );
}

interface LeadingOption {
  value: string;
  label: string;
  detail?: string | undefined;
  /** Why it cannot be picked now; shown in place of the detail. */
  blocked?: string | undefined;
}

export interface ModelPickerListProps {
  options: readonly UnifiedModelOption[];
  tabs: readonly ModelProviderTab[];
  value: string;
  onPick: (value: string) => void;
  pinned?: readonly string[];
  /** Absent: the list offers no favorites. */
  onTogglePin?: (option: UnifiedModelOption) => void;
  /** A first row that is not a model, e.g. "follow the chat model". */
  leadingOption?: LeadingOption;
  /** Shows capabilities and prices beside each name, and each provider's billing once. */
  detailed?: boolean;
  /** The pick on its way; nothing else can be picked meanwhile. */
  pendingValue?: string | null;
  /** Opens the settings of a provider that has nothing to pick, or without a tab, the place to connect one. */
  onOpenProvider?: (tabId?: string) => void;
  /** The job this list picks for: what fits comes first, unstated kinds after it, the rest on request. Absent: every model alike. */
  job?: ModelKind;
}

/** The model server on this computer, whose models can also be downloaded. */
const LOCAL_TAB: ModelProviderTab = { id: `${API_PROVIDER_PREFIX}ollama`, label: "Ollama" };

/** The end of the local server's tab: models for this job that are not here yet. */
function PickerDownloads({ job, options, onPick, onPanel }: {
  job: ModelKind;
  /** The local models that can be picked for the job. */
  options: readonly UnifiedModelOption[];
  onPick: (value: string) => void;
  /** Whether one model's facts take the place of the list. */
  onPanel: (open: boolean) => void;
}) {
  const api = getApi();
  const models = useLocalModels(api);
  const [model, setModel] = useState<OfferedModel | null>(null);
  useEffect(() => {
    onPanel(model !== null);
    return () => onPanel(false);
  }, [model, onPanel]);
  if (!model) return <OfferedModels api={api} job={job} models={models} onOpen={setModel} className="border-t border-border/(--opacity-medium) p-2" />;
  const here = options.find((option) => parseUnifiedValue(option.value)?.modelId === model.name);
  return (
    <LocalModelPanel api={api} model={model} job={job} models={models} className="bg-popover p-2" onBack={() => setModel(null)}
      onReady={here ? () => onPick(here.value) : undefined} />
  );
}

/** Search over every provider, a column of provider tabs (favorites first) and the open tab's models. */
export function ModelPickerList({
  options, tabs: connectedTabs, value, onPick, pinned = [], onTogglePin, leadingOption, detailed = false, pendingValue = null, onOpenProvider, job,
}: ModelPickerListProps) {
  const { t } = useTranslation();
  const baseId = useId();
  const panelId = `${baseId}-panel`;
  const tabId = (id: string) => `${baseId}-tab-${id}`;
  const columnRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const withoutSafeguards = useKnownWithoutSafeguards();
  const [query, setQuery] = useState("");
  const [favoritesFull, setFavoritesFull] = useState(false);
  const favorites = useMemo(() => favoriteModelOptions(options, pinned), [options, pinned]);
  const [showAll, setShowAll] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  // Its models can be downloaded before it has any, so for a job it is always there.
  const downloads = job !== undefined && job !== "chat";
  const tabs = useMemo(() => downloads && !connectedTabs.some((tab) => tab.id === LOCAL_TAB.id) ? [...connectedTabs, LOCAL_TAB] : connectedTabs,
    [connectedTabs, downloads]);
  const fits = (option: UnifiedModelOption) => job === undefined || optionFit(job, option) !== "no";
  // The model in use stays listed whatever its kind is said to be.
  const listed = (option: UnifiedModelOption) => fits(option) || showAll || option.value === value;
  const shownFavorites = favorites.filter(listed);
  const pickable = (option: UnifiedModelOption) => option.blocked === undefined && fits(option);
  const favoriteValues = useMemo(() => new Set(favorites.map((option) => option.value)), [favorites]);
  const canFavorite = onTogglePin !== undefined;
  // Null until the user first acts: answers that arrive while the list opens may still decide the tab, a later one or a new
  // star must not move it under the pointer.
  const [chosenTab, setChosenTab] = useState<string | null>(null);
  const tabIds = [...(canFavorite ? [FAVORITES_TAB] : []), ...tabs.map((tab) => tab.id)];
  const currentProvider = options.find((option) => option.value === value)?.providerId ?? parseUnifiedValue(value)?.providerId;
  const wantedTab = chosenTab ?? (canFavorite && (job === undefined ? favorites.length > 0 : shownFavorites.some(pickable)) ? FAVORITES_TAB : currentProvider);
  const usefulTab = job === undefined ? undefined
    : tabs.find((tab) => options.some((option) => option.providerId === tab.id && pickable(option)));
  const openTabId = wantedTab !== undefined && tabIds.includes(wantedTab)
    ? wantedTab
    : (usefulTab ?? tabs.find((tab) => !tab.problem) ?? tabs[0])?.id ?? FAVORITES_TAB;
  const settleTab = () => setChosenTab((chosen) => chosen ?? openTabId);
  const openTab = tabs.find((tab) => tab.id === openTabId);
  const [activeValue, setActiveValue] = useState(value);

  const indexed = useMemo<IndexedOption[]>(() => options.map((option) => {
    const modelId = parseUnifiedValue(option.value)?.modelId || option.modelId;
    const upstream = upstreamModelProvider(modelId, option.providerId, option.providerLabel, t("llmTab.modelOtherGroup"));
    const tab = tabs.find((candidate) => candidate.id === option.providerId);
    return {
      option,
      upstream,
      free: option.entry?.tags?.free === true || isOpenRouterFreeModel(modelId),
      searchText: normalizeProviderSearch([
        modelId, option.modelId, option.entry?.name, upstream.id, upstream.label,
        option.providerLabel, option.vendorLabel, tab?.label, tab?.kind,
      ].join(" ")),
    };
  }), [options, tabs, t]);
  const normalizedQuery = normalizeProviderSearch(query);
  const searching = normalizedQuery !== "";
  const matches = useMemo(() => {
    const terms = normalizedQuery.split(/\s+/).filter(Boolean);
    return indexed.filter(({ free, searchText }) => terms.every((term) =>
      term === "free" || term === "무료" ? free : searchText.includes(term)));
  }, [indexed, normalizedQuery]);

  const providerGroups = (searching ? tabs : openTab ? [openTab] : [])
    .map((tab) => {
      const items = matches.filter(({ option }) => option.providerId === tab.id && (searching || listed(option)));
      const label = items[0]?.option.providerLabel ?? tab.label;
      return {
        tab,
        groups: job === undefined ? upstreamGroups(items, label)
          : kindGroups(items, label, job, { unknown: t("modelPicker.kindUnknown"), other: t("modelPicker.kindOther") }),
      };
    })
    .filter(({ groups }) => groups.length > 0);
  const showsFavorites = !searching && openTabId === FAVORITES_TAB;
  const shownValues = [
    ...(leadingOption ? [leadingOption.value] : []),
    ...(showsFavorites ? shownFavorites.map((option) => option.value)
      : providerGroups.flatMap(({ groups }) => groups.flatMap((group) => group.items.map((option) => option.value)))),
  ];
  const starId = (rowValue: string) => `${baseId}-star-${shownValues.indexOf(rowValue)}`;
  const starIds = canFavorite
    ? options.filter((option) => option.pin !== undefined && shownValues.includes(option.value)).map((option) => starId(option.value))
    : [];
  const rovingValue = [activeValue, value].find((candidate) => shownValues.includes(candidate)) ?? shownValues[0];

  const optionElements = () => [...panelRef.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? []];
  const focusModels = () => {
    const elements = optionElements();
    (elements.find((element) => element.tabIndex === 0) ?? elements[0] ?? panelRef.current?.querySelector<HTMLElement>("button"))?.focus();
  };
  const openTabFromColumn = (id: string) => {
    setChosenTab(id);
    setQuery("");
    setFavoritesFull(false);
    if (panelRef.current) panelRef.current.scrollTop = 0;
  };
  const focusTab = (id: string) => {
    const element = columnRef.current?.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(id)}"]`);
    element?.focus();
    element?.scrollIntoView?.({ block: "nearest" });
  };
  const blockedValues = new Set([...(leadingOption ? [leadingOption] : []), ...options].filter((option) => option.blocked !== undefined).map((option) => option.value));
  const pick = (picked: string) => { if (pendingValue === null && !blockedValues.has(picked)) onPick(picked); };

  const handleColumnKey = (event: React.KeyboardEvent) => {
    if (event.key === "ArrowRight") {
      event.preventDefault();
      focusModels();
      return;
    }
    const at = tabIds.indexOf(openTabId);
    const next = event.key === "ArrowDown" ? tabIds[(at + 1) % tabIds.length]
      : event.key === "ArrowUp" ? tabIds[(at - 1 + tabIds.length) % tabIds.length]
        : event.key === "Home" ? tabIds[0] : event.key === "End" ? tabIds.at(-1) : undefined;
    if (next === undefined) return;
    event.preventDefault();
    openTabFromColumn(next);
    focusTab(next);
  };
  const handlePanelKey = (event: React.KeyboardEvent) => {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      focusTab(openTabId);
      return;
    }
    const elements = optionElements();
    const at = elements.findIndex((element) => element.closest("[data-model-row]")?.contains(event.target as Node));
    if (at < 0) return;
    const next = event.key === "ArrowDown" ? (at + 1) % elements.length
      : event.key === "ArrowUp" ? (at - 1 + elements.length) % elements.length
        : event.key === "Home" ? 0 : event.key === "End" ? elements.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    elements[next]?.focus();
  };
  const handleSearchKey = (event: React.KeyboardEvent) => {
    // The Enter or arrow that commits composed text belongs to the text.
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (searching) optionElements()[0]?.focus();
      else focusModels();
    } else if (event.key === "Enter" && searching) {
      event.preventDefault();
      const candidates = shownValues.filter((candidate) => candidate !== leadingOption?.value && !blockedValues.has(candidate));
      const first = candidates.find((candidate) => options.some((option) => option.value === candidate && fits(option))) ?? candidates[0];
      if (first !== undefined) pick(first);
    }
  };

  const toggleFavorite = (option: UnifiedModelOption, element: HTMLElement) => {
    const adding = !favoriteValues.has(option.value);
    const shownPins = () => pinned.filter((pin) => favoriteModelOptions(options, [pin]).length > 0);
    if (adding && (pinned.length >= MAX_STORED_PINNED_MODELS || shownPins().length >= MAX_PINNED_MODELS)) {
      setFavoritesFull(true);
      return;
    }
    setFavoritesFull(false);
    // On the favorites tab the row leaves with its star, so focus moves on before it does.
    if (!adding && showsFavorites) {
      const row = element.closest("[data-model-row]");
      const neighbour = (row?.nextElementSibling ?? row?.previousElementSibling)?.querySelector<HTMLElement>('[role="option"]');
      if (neighbour) neighbour.focus();
      else focusTab(FAVORITES_TAB);
    }
    onTogglePin?.(option);
  };

  const optionProps = (rowValue: string, label?: string) => ({
    role: "option",
    "aria-selected": rowValue === value,
    "aria-disabled": pendingValue !== null || blockedValues.has(rowValue) || undefined,
    ...(label ? { "aria-label": label } : {}),
    tabIndex: rowValue === rovingValue ? 0 : -1,
    "data-model-value": rowValue,
    onFocus: () => setActiveValue(rowValue),
    onClick: () => pick(rowValue),
    onKeyDown: (event: React.KeyboardEvent) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      pick(rowValue);
    },
    className: "flex min-w-0 flex-1 cursor-pointer items-start gap-2 rounded-md px-2 py-2 text-left text-body-sm outline-none focus-visible:ring-2 focus-visible:ring-ring aria-disabled:cursor-default",
  });
  const mark = (rowValue: string) => (
    <span className="flex h-lh w-3.5 shrink-0 items-center" aria-hidden="true">
      {rowValue === pendingValue ? <Loader size={14} /> : rowValue === value ? <Check className="h-3.5 w-3.5 text-primary" /> : null}
    </span>
  );
  const row = (option: UnifiedModelOption, heading?: string) => {
    const tab = tabs.find((candidate) => candidate.id === option.providerId);
    const where = tab ? providerName(tab) : option.providerLabel;
    const favorite = favoriteValues.has(option.value);
    const kind = fits(option) ? undefined : option.kinds?.at(-1);
    const remark = option.blocked ?? (kind ? t(KIND_LABEL_KEYS[kind]) : undefined);
    // Who serves the model, unless the tab, the heading above it or the text beside it already says so.
    const namesServer = !showsFavorites && heading === undefined
      && normalizeProviderSearch(option.vendorLabel) !== normalizeProviderSearch(tab?.label ?? option.providerLabel)
      && option.vendorLabel !== option.providerLabel;
    return (
      <div
        key={option.value}
        role="presentation"
        data-model-row=""
        className="flex min-w-0 items-start rounded-md transition-colors duration-(--motion-fast) ease-standard hover:bg-accent has-[[role=option]:focus-visible]:bg-accent motion-reduce:transition-none"
      >
        <div {...optionProps(option.value)}>
          {mark(option.value)}
          <span className={cn("flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-3", (option.blocked !== undefined || !fits(option)) && "text-muted-foreground")}>
            {detailed ? (
              <span className="min-w-0 flex-auto">
                <ModelSelectItemContent
                  option={option.modelId}
                  {...(option.entry ? { entry: option.entry } : {})}
                  {...(namesServer ? { provider: option.vendorLabel } : {})}
                  {...(option.vision === true ? { vision: true } : {})}
                  {...(option.toolCall ? { toolCall: option.toolCall } : {})}
                  {...(option.reasoning ? { reasoning: option.reasoning } : {})}
                  {...(option.reasoningUnstatedVendor ? { reasoningUnstatedVendor: option.reasoningUnstatedVendor } : {})}
                  {...(option.facts ? { factsOverride: option.facts } : {})}
                  {...(option.unlisted ? { tone: "destructive" as const } : {})}
                />
              </span>
            ) : <span className="min-w-0 wrap-anywhere" data-model-id={option.modelId}>{option.modelId}</span>}
            {option.providerId === LOCAL_PROVIDER_ID && (saysSafeguardsRemoved(option.modelId) || withoutSafeguards.has(option.modelId)) ? <SafeguardsRemoved /> : null}
            {showsFavorites ? <span className="min-w-0 wrap-anywhere text-caption text-muted-foreground" data-model-where="">{where}</span> : null}
            {remark ? <span className="basis-full text-caption wrap-anywhere text-muted-foreground" data-model-remark="">{remark}</span> : null}
          </span>
        </div>
        {canFavorite && option.pin !== undefined ? (
          <button
            type="button"
            id={starId(option.value)}
            tabIndex={option.value === rovingValue ? 0 : -1}
            aria-pressed={favorite}
            aria-label={t("modelPicker.favoriteOf", { model: option.modelId })}
            title={t("modelPicker.favoriteOf", { model: option.modelId })}
            data-testid={`model-picker-star:${option.value}`}
            onClick={(event) => toggleFavorite(option, event.currentTarget)}
            className={cn(
              "inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-md outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
              favorite ? "ave-mark-warning" : "text-muted-foreground",
            )}
          >
            <Star className={cn("size-4", favorite && "fill-current")} aria-hidden="true" />
          </button>
        ) : null}
      </div>
    );
  };

  const leadingNote = leadingOption?.blocked ?? leadingOption?.detail;
  const note = "px-3 py-4 text-center text-body-sm text-muted-foreground";
  const providerSection = ({ tab, groups }: (typeof providerGroups)[number]) => {
    // One credential serves the whole provider, so its first model answers for all of them.
    const billing = detailed ? modelBillingDisclosure(groups[0]?.items[0]?.billingRoute, t) : undefined;
    const billingId = `${baseId}-billing-${tab.id}`;
    return (
      <OptionSection key={tab.id} label={providerName(tab)} providerId={tab.id} describedBy={billing ? billingId : undefined}>
        {searching ? (
          <div className="flex flex-wrap gap-x-1.5 px-2 pt-2 pb-1 text-caption font-medium text-muted-foreground" aria-hidden="true" data-model-group="">
            <span>{tab.label}</span>
            {tab.kind ? <span className="font-normal">{tab.kind}</span> : null}
          </div>
        ) : null}
        {billing ? (
          <div id={billingId} aria-hidden="true" className="px-2 pb-1 text-caption wrap-anywhere text-muted-foreground" data-model-billing={tab.id}>{billing}</div>
        ) : null}
        {groups.map((group) => group.label === null ? group.items.map((option) => row(option)) : (
          <OptionSection key={group.id} label={group.label}>
            <div className="px-2 pt-2 pb-1 text-caption text-muted-foreground" aria-hidden="true" data-model-group="">{group.label}</div>
            {group.items.map((option) => row(option, group.label ?? undefined))}
          </OptionSection>
        ))}
      </OptionSection>
    );
  };
  // A provider without any chat model already says so through its `problem`.
  const problem = openTab?.problem
    ?? (job !== undefined && job !== "chat" && openTab?.listFailed && !options.some((option) => option.providerId === openTab.id && pickable(option)) ? "catalogue-failed" : undefined);
  const problemText = !searching && openTab && problem
    ? problem === "not-connected"
      ? t("modelPicker.notConnected", { provider: providerName(openTab) })
      : t(CHAT_BLOCKER_MESSAGE_KEYS[problem])
    : undefined;
  const nothingFits = job !== undefined && !searching && !problemText && !openTab?.loading && tabs.length > 0
    && (showsFavorites ? favorites.length > 0 && shownFavorites.length === 0 : providerGroups.length === 0);
  const connect = job !== undefined && onOpenProvider ? (
    <Button type="button" variant="outline" size="sm" onClick={() => onOpenProvider()} data-testid="model-picker-connect-provider">
      {t("modelPicker.connectProvider")}
    </Button>
  ) : null;
  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      data-testid="model-picker-list"
      onPointerDownCapture={settleTab}
      onKeyDownCapture={settleTab}
      // Assistive technology clicks without a pointer or a key.
      onClickCapture={settleTab}
    >
      <div className="shrink-0 border-b border-border/(--opacity-medium) p-2">
        <Input
          type="search"
          data-settings-transient="model-filter"
          value={query}
          onChange={(event) => {
            // Here and not on capture: a render between the two would put the old text back over text that no key announced.
            settleTab();
            setQuery(event.target.value);
          }}
          onKeyDown={handleSearchKey}
          placeholder={t("modelPicker.searchPlaceholder")}
          aria-label={t("modelPicker.searchPlaceholder")}
          aria-controls={panelId}
          autoComplete="off"
          data-testid="llm-tab:model-search"
        />
      </div>
      {/* The status line takes its room from the lists: a taller card would move the search field while the user types. */}
      <div className="grid h-[min(22.5rem,44vh)] min-h-32 shrink grid-cols-[minmax(6.5rem,29%)_minmax(0,1fr)] grid-rows-[minmax(0,1fr)_auto]">
        {tabIds.length > 0 ? (
          <div
            ref={columnRef}
            role="tablist"
            aria-orientation="vertical"
            aria-label={t("modelPicker.providers")}
            onKeyDown={handleColumnKey}
            className="flex min-w-0 flex-col gap-0.5 overflow-y-auto border-r border-border/(--opacity-medium) bg-muted p-1.5"
          >
            {tabIds.map((id) => {
              const tab = tabs.find((candidate) => candidate.id === id);
              const open = id === openTabId;
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  id={tabId(id)}
                  aria-selected={open && !searching}
                  aria-controls={panelId}
                  tabIndex={open ? 0 : -1}
                  data-tab-id={id}
                  data-testid={`model-picker-tab:${id}`}
                  {...(tab ? {} : { "aria-label": t("modelPicker.favorites"), title: t("modelPicker.favorites") })}
                  onClick={() => openTabFromColumn(id)}
                  className="shrink-0 rounded-md px-2.5 py-1.5 text-left text-body-sm leading-tight wrap-anywhere text-muted-foreground outline-none transition-colors duration-(--motion-fast) ease-standard hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-selected:bg-background aria-selected:font-medium aria-selected:text-foreground aria-selected:shadow-e1 motion-reduce:transition-none"
                >
                  {tab ? (
                    <>
                      {tab.label}
                      {tab.kind ? <span className="block text-caption font-normal text-muted-foreground">{tab.kind}</span> : null}
                    </>
                  ) : <Star className="my-1 size-4 fill-current text-warning-fill" aria-hidden="true" />}
                </button>
              );
            })}
          </div>
        ) : null}
        <div
          ref={panelRef}
          id={panelId}
          role="tabpanel"
          {...(searching || tabIds.length === 0 ? { "aria-label": t("modelPicker.models") } : { "aria-labelledby": tabId(openTabId) })}
          onKeyDown={handlePanelKey}
          className={cn("min-w-0 overflow-y-auto p-1.5", tabIds.length === 0 && "col-span-2")}
        >
          {shownValues.length > 0 && !panelOpen ? (
            <div role="listbox" aria-label={t("modelPicker.models")} aria-busy={pendingValue !== null}>
              {leadingOption && (
                <div role="presentation" data-model-row="" className="flex rounded-md hover:bg-accent">
                  <div {...optionProps(leadingOption.value)}>
                    {mark(leadingOption.value)}
                    <span className={cn("min-w-0 wrap-anywhere", leadingOption.blocked && "text-muted-foreground")}>
                      {leadingOption.label}
                      {leadingNote ? <span className="block text-caption text-muted-foreground">{leadingNote}</span> : null}
                    </span>
                  </div>
                </div>
              )}
              {showsFavorites ? shownFavorites.map((option) => row(option)) : providerGroups.map(providerSection)}
            </div>
          ) : null}
          {/* A listbox may own only options, so assistive technology finds the stars drawn in its rows here instead. */}
          {/* biome-ignore lint/a11y/useSemanticElements: it owns the stars by id; a fieldset would have to contain them. */}
          {starIds.length > 0 ? <div role="group" aria-label={t("modelPicker.favorites")} aria-owns={starIds.join(" ")} /> : null}
          {showsFavorites && canFavorite && favorites.length === 0 ? (
            <p className={note}>{tabs.length === 0 ? t("modelPicker.noProvider") : t("modelPicker.favoritesEmpty")}</p>
          ) : null}
          {tabs.length === 0 && !canFavorite && options.length === 0 ? (
            <p className={note} data-testid="llm-tab:model-none">{t("modelPicker.noProvider")}</p>
          ) : null}
          {/* Always mounted, so a screen reader hears the text change from loading to its outcome. */}
          <div role="status">
            {nothingFits && !panelOpen ? (
              <p className={note} data-testid="model-picker-nothing-fits">{t(showsFavorites ? "modelPicker.noFittingFavorite" : "modelPicker.noFittingModel")}</p>
            ) : null}
            {problemText ? <p className={note} data-testid="model-picker-problem">{problemText}</p> : null}
            {!searching && openTab?.loading ? <p className={note}>{t("modelPicker.loading")}</p> : null}
          </div>
          {connect && !panelOpen && ((nothingFits && !showsFavorites) || tabs.length === 0) ? <div className="flex justify-center pb-4">{connect}</div> : null}
          {problemText && onOpenProvider && openTab ? (
            <div className="-mt-2 flex justify-center px-3 pb-4">
              <Button type="button" variant="outline" size="sm" onClick={() => onOpenProvider(openTab.id)} data-testid="model-picker-connect">
                {t(problem === "not-connected" ? "modelPicker.connect" : "modelPicker.openProvider")}
              </Button>
            </div>
          ) : null}
          {downloads && !searching && openTabId === LOCAL_TAB.id ? (
            <PickerDownloads key={job} job={job} onPick={pick} onPanel={setPanelOpen}
              options={options.filter((option) => option.providerId === LOCAL_TAB.id && pickable(option))} />
          ) : null}
        </div>
        <div
          aria-live="polite"
          role="status"
          className={searching || favoritesFull ? "col-span-2 border-t border-border/(--opacity-medium) px-3 py-1.5 text-caption text-muted-foreground" : "sr-only"}
          data-testid="llm-tab:model-search-status"
        >
          {favoritesFull ? t("modelPicker.favoritesFull", { count: MAX_PINNED_MODELS })
            : searching ? (matches.length === 0
              ? <span data-testid="llm-tab:model-no-results">{t("llmTab.modelNoResults")}</span>
              : t("llmTab.modelMatchCount", { count: matches.length })) : null}
        </div>
        {job !== undefined ? (
          <div className="col-span-2 flex items-center gap-2 border-t border-border/(--opacity-medium) px-3 py-2 text-caption text-muted-foreground">
            {job !== "chat" && !showAll ? <span className="min-w-0 wrap-anywhere">{t("modelPicker.onlyKind", { kind: t(KIND_LABEL_KEYS[job]) })}</span> : null}
            <label htmlFor={`${baseId}-all`} className="ml-auto shrink-0">{t("modelPicker.showAll")}</label>
            <Switch id={`${baseId}-all`} checked={showAll} onCheckedChange={setShowAll} data-testid="model-picker-show-all" />
          </div>
        ) : null}
      </div>
    </div>
  );
}
