import type { SessionRepository } from "../memory/session-repository.js";
import { InvalidSessionFilenameError, isSessionIoError } from "../memory/session-read-error.js";
import { isRecord } from "../shared/is-record.js";
import type { ModelUsageSegment } from "../shared/model-pricing.js";
import { localDateKey, localMonthStartKey, localMondayWeekStartKey, shiftLocalDateKey } from "../shared/local-date.js";
import {
  normalizeSubscriptionUsageTelemetry,
  type SubscriptionRuntimeId,
  type SubscriptionUsageSource,
  type SubscriptionUsageTelemetry,
} from "../shared/subscription-runtime.js";
import { isLLMVendor, type LLMVendor } from "./llm/types.js";
import { normalizeAiSdkUsageForCost } from "./llm/pricing.js";
import { LEGACY_ROUTE_UNRECORDED, parseResolvedModelPricing, recordedUsageSegmentPricing, type RecordedModelPricing, type UnknownModelPricingReason } from "../shared/model-pricing.js";
import { averageDailyCost, computeCost } from "../shared/pricing-data.js";
import { BACKGROUND_USAGE_KINDS, type BackgroundUsageKind } from "../shared/background-usage-kinds.js";
import type { BackgroundUsageLog, BackgroundUsageRow } from "./background-usage-log.js";
import { MODEL_CALL_FUNCTION_IDS } from "./telemetry/model-call-ids.js";

export interface UsageTurnEntry {
  timestamp: string;
  sessionId: string;
  type: string;
  tokenUsage?: ModelUsageSegment["tokenUsage"];
  usageByModel?: ModelUsageSegment[];
  modelSettings?: { pricing?: unknown };
  /** Untrusted persisted subscription telemetry; normalize before use. */
  subscriptionUsage?: unknown;
  route?: string;
  input?: string;
  /** Set when the entry is not a turn of the main conversations; it then has no place among the top conversations. */
  background?: BackgroundUsageKind;
}

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  /** Subtotal of priced requests. Unknown requests contribute no amount. */
  cost: number;
  /** A known price can contribute a zero subtotal. */
  hasPricedCost?: true;
  unknownCostTurns?: number;
  endpointPriceUnavailableTurns?: number;
  legacyRouteUnrecordedTurns?: number;
}

export interface UsagePerVendor extends UsageTotals {
  vendor: string;
  model: string;
}

export interface UsageTrendPoint extends UsageTotals {
  date: string; // YYYY-MM-DD
}

export interface UsageConversation extends UsageTotals {
  sessionId: string;
  turns: number;
  firstInput?: string;
}

// Subscription telemetry is token-only and must never enter API pricing or cost projections.
interface SubscriptionUsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  /** Number of measured provider request segments, not billable API turns. */
  segments: number;
}

interface SubscriptionUsagePerRuntime extends SubscriptionUsageTotals {
  provider: SubscriptionRuntimeId;
  model: string;
}

interface SubscriptionUsageTrendPoint extends SubscriptionUsageTotals {
  date: string; // YYYY-MM-DD
}

interface SubscriptionUsageSummary {
  today: SubscriptionUsageTotals;
  thisWeek: SubscriptionUsageTotals;
  thisMonth: SubscriptionUsageTotals;
  perRuntime: SubscriptionUsagePerRuntime[];
  perModel: SubscriptionUsagePerRuntime[];
  trend: SubscriptionUsageTrendPoint[];
  /** Separate provenance totals; never interpreted as price information. */
  sources: Record<SubscriptionUsageSource, SubscriptionUsageTotals>;
}

/** One kind of background use, in the page's two separate accounts: priced calls and subscription tokens. */
interface BackgroundUsageTotals {
  kind: BackgroundUsageKind;
  usage: UsageTotals;
  subscription: SubscriptionUsageTotals;
}

export interface UsageSummary {
  /** Coverage can omit unsaved sessions or turns without persisted summaries. */
  auditIncomplete?: true;
  today: UsageTotals;
  thisWeek: UsageTotals;
  thisMonth: UsageTotals;
  perVendor: UsagePerVendor[];
  perModel: UsagePerVendor[];
  trend: UsageTrendPoint[];
  /** Ranked by priced spend, with totals drawn only from priced requests. */
  topConversations: UsageConversation[];
  /** Activity with or without a recorded price, ranked by total tokens. */
  topConversationsByTokens: UsageConversation[];
  subscription: SubscriptionUsageSummary;
  /** The kinds with any use. The totals above already include them. */
  background: BackgroundUsageTotals[];
  generatedAt: string;
}

function emptyTotals(): UsageTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    cost: 0,
  };
}

function emptySubscriptionTotals(): SubscriptionUsageTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
    segments: 0,
  };
}

function emptySubscriptionSources(): Record<SubscriptionUsageSource, SubscriptionUsageTotals> {
  return {
    "provider-reported": emptySubscriptionTotals(),
    "local-estimate": emptySubscriptionTotals(),
  };
}

type UsageVendor = LLMVendor | "unknown";

function parseRoute(route: string | undefined): { vendor: UsageVendor; model: string } {
  if (!route) return { vendor: "unknown", model: "unknown" };
  const [v, ...rest] = route.split("/");
  if (!isLLMVendor(v)) {
    // Legacy bare-route usage stays visible but unpriced; do not assign it to the default vendor.
    return { vendor: "unknown", model: route };
  }
  const vendor: LLMVendor = v;
  return { vendor, model: rest.join("/") || "unknown" };
}

type UsageSegment = {
  vendor: UsageVendor;
  model: string;
  tokenUsage: NonNullable<UsageTurnEntry["tokenUsage"]>;
  pricing?: RecordedModelPricing;
};

function parseSubscriptionUsageSegments(entry: UsageTurnEntry): SubscriptionUsageTelemetry[] {
  if (!Array.isArray(entry.subscriptionUsage)) return [];
  const segments: SubscriptionUsageTelemetry[] = [];
  for (const raw of entry.subscriptionUsage) {
    const telemetry = normalizeSubscriptionUsageTelemetry(raw);
    if (telemetry) segments.push(telemetry);
  }
  return segments;
}

function parseUsageSegments(entry: UsageTurnEntry): UsageSegment[] {
  const recordedRoute = parseRoute(entry.route);
  const recordedPricing = parseResolvedModelPricing(entry.modelSettings?.pricing);
  if (entry.usageByModel?.length) {
    const primary = { vendorProvider: recordedRoute.vendor, vendorModel: recordedRoute.model, pricing: recordedPricing };
    return entry.usageByModel.map((segment) => {
      const model = segment.vendorModel || "unknown";
      // Renamed or retired vendor IDs retain their usage as visible, unpriced segments.
      const pricing = recordedUsageSegmentPricing({ ...segment, vendorModel: model }, primary);
      return isLLMVendor(segment.vendorProvider)
        ? { vendor: segment.vendorProvider, model, tokenUsage: segment.tokenUsage, pricing }
        : { vendor: "unknown" as const, model: `${segment.vendorProvider}/${model}`, tokenUsage: segment.tokenUsage, pricing };
    });
  }
  if (!entry.tokenUsage) return [];
  const { vendor, model } = recordedRoute;
  const tokenUsage =
    vendor === "claude"
      // Legacy rows without normalized segments use raw SDK semantics; split cache input before pricing.
      ? normalizeAiSdkUsageForCost(entry.tokenUsage, vendor)
      : entry.tokenUsage;
  return [{ vendor, model, tokenUsage, pricing: recordedPricing }];
}

function addTo(
  target: UsageTotals,
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite: number,
  vendor: UsageVendor,
  cost: number | undefined,
  unknownPricingReason: UnknownModelPricingReason | undefined,
): void {
  target.inputTokens += input;
  target.outputTokens += output;
  target.cacheReadTokens += cacheRead;
  target.cacheWriteTokens += cacheWrite;

  // Unknown legacy cache semantics must not inflate totals beyond input plus output.
  target.totalTokens +=
    vendor === "claude"
      ? input + output + cacheRead + cacheWrite
      : input + output;
  const subtotal = cost === undefined ? undefined : target.cost + cost;
  if (subtotal !== undefined && Number.isFinite(subtotal)) {
    target.cost = subtotal;
    target.hasPricedCost = true;
  } else {
    target.unknownCostTurns = (target.unknownCostTurns ?? 0) + 1;
  }
  if (unknownPricingReason === "endpoint-price-unavailable") {
    target.endpointPriceUnavailableTurns = (target.endpointPriceUnavailableTurns ?? 0) + 1;
  } else if (unknownPricingReason === "legacy-route-unrecorded") {
    target.legacyRouteUnrecordedTurns = (target.legacyRouteUnrecordedTurns ?? 0) + 1;
  }
}

function addSubscriptionTo(
  target: SubscriptionUsageTotals,
  telemetry: SubscriptionUsageTelemetry,
): void {
  target.inputTokens += telemetry.inputTokens;
  target.outputTokens += telemetry.outputTokens;
  target.cacheReadTokens += telemetry.cacheReadTokens ?? 0;
  target.cacheWriteTokens += telemetry.cacheWriteTokens ?? 0;
  target.reasoningOutputTokens += telemetry.reasoningOutputTokens ?? 0;
  // Use canonical reported or estimated totalTokens; cache and reasoning are not additive extras.
  target.totalTokens += telemetry.totalTokens;
  target.segments += 1;
}

export function computeUsageSummary(
  entries: UsageTurnEntry[],
  now: Date = new Date(),
  detailRange?: UsageRangeOptions,
): UsageSummary {
  const todayKey = localDateKey(now);
  const weekKey = localMondayWeekStartKey(now);
  const monthKey = localMonthStartKey(now);

  const today = emptyTotals();
  const thisWeek = emptyTotals();
  const thisMonth = emptyTotals();

  const perVendorMap = new Map<string, UsagePerVendor>();
  const perModelMap = new Map<string, UsagePerVendor>();
  const trendMap = new Map<string, UsageTrendPoint>();
  const convMap = new Map<string, UsageConversation>();
  const pricedConvMap = new Map<string, UsageConversation>();
  const backgroundMap = new Map<BackgroundUsageKind, BackgroundUsageTotals>();

  const subscription = {
    today: emptySubscriptionTotals(),
    thisWeek: emptySubscriptionTotals(),
    thisMonth: emptySubscriptionTotals(),
    perRuntime: [] as SubscriptionUsagePerRuntime[],
    perModel: [] as SubscriptionUsagePerRuntime[],
    trend: [] as SubscriptionUsageTrendPoint[],
    sources: emptySubscriptionSources(),
  };
  const subscriptionPerRuntimeMap = new Map<SubscriptionRuntimeId, SubscriptionUsagePerRuntime>();
  const subscriptionPerModelMap = new Map<string, SubscriptionUsagePerRuntime>();
  const subscriptionTrendMap = new Map<string, SubscriptionUsageTrendPoint>();

  for (const e of entries) {
    const ts = new Date(e.timestamp);
    if (Number.isNaN(ts.getTime())) continue;
    const dKey = localDateKey(ts);
    // Calendar cards and the selected period share the same scan and pricing decisions.
    const inDetails = !detailRange || (dKey >= detailRange.dateFrom && dKey <= detailRange.dateTo);
    const throughToday = !detailRange || dKey <= todayKey;
    const inWeek = throughToday && dKey >= weekKey;
    const inMonth = throughToday && dKey >= monthKey;
    const subscriptionSegments = parseSubscriptionUsageSegments(e);
    const segments = parseUsageSegments(e);
    if (segments.length === 0 && subscriptionSegments.length === 0) continue;

    let background = inDetails && e.background ? backgroundMap.get(e.background) : undefined;
    if (inDetails && e.background && !background) {
      background = { kind: e.background, usage: emptyTotals(), subscription: emptySubscriptionTotals() };
      backgroundMap.set(e.background, background);
    }

    for (const telemetry of subscriptionSegments) {
      if (background) addSubscriptionTo(background.subscription, telemetry);
      if (dKey === todayKey) addSubscriptionTo(subscription.today, telemetry);
      if (inWeek) addSubscriptionTo(subscription.thisWeek, telemetry);
      if (inMonth) addSubscriptionTo(subscription.thisMonth, telemetry);
      if (!inDetails) continue;
      addSubscriptionTo(subscription.sources[telemetry.source], telemetry);

      let runtime = subscriptionPerRuntimeMap.get(telemetry.provider);
      if (!runtime) {
        runtime = { provider: telemetry.provider, model: "*", ...emptySubscriptionTotals() };
        subscriptionPerRuntimeMap.set(telemetry.provider, runtime);
      }
      addSubscriptionTo(runtime, telemetry);

      const modelKey = `${telemetry.provider}\u0000${telemetry.model}`;
      let model = subscriptionPerModelMap.get(modelKey);
      if (!model) {
        model = { provider: telemetry.provider, model: telemetry.model, ...emptySubscriptionTotals() };
        subscriptionPerModelMap.set(modelKey, model);
      }
      addSubscriptionTo(model, telemetry);

      let trendPoint = subscriptionTrendMap.get(dKey);
      if (!trendPoint) {
        trendPoint = { date: dKey, ...emptySubscriptionTotals() };
        subscriptionTrendMap.set(dKey, trendPoint);
      }
      addSubscriptionTo(trendPoint, telemetry);
    }

    if (segments.length === 0) continue;

    let owner = background?.usage;
    if (inDetails && !owner) {
      const c = convMap.get(e.sessionId) ?? { sessionId: e.sessionId, turns: 0, firstInput: e.input, ...emptyTotals() };
      convMap.set(e.sessionId, c);
      c.turns += 1;
      owner = c;
    }

    let countedPricedTurn = false;
    for (const segment of segments) {
      const { vendor, model, tokenUsage } = segment;
      const {
        inputTokens,
        outputTokens,
        cacheReadTokens = 0,
        cacheWriteTokens = 0,
      } = tokenUsage;
      const pricing = segment.pricing ?? LEGACY_ROUTE_UNRECORDED;
      const unknownPricingReason = pricing.source === "unknown" ? pricing.reason : undefined;
      const cost = pricing.source !== "unknown" ? computeCost(tokenUsage, pricing.rates, vendor) : undefined;

      if (dKey === todayKey) addTo(today, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, vendor, cost, unknownPricingReason);
      if (inWeek) addTo(thisWeek, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, vendor, cost, unknownPricingReason);
      if (inMonth) addTo(thisMonth, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, vendor, cost, unknownPricingReason);
      if (!owner) continue;

      const vKey = vendor;
      let v = perVendorMap.get(vKey);
      if (!v) {
        v = { vendor, model: "*", ...emptyTotals() };
        perVendorMap.set(vKey, v);
      }
      addTo(v, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, vendor, cost, unknownPricingReason);

      const mKey = `${vendor}/${model}`;
      let m = perModelMap.get(mKey);
      if (!m) {
        m = { vendor, model, ...emptyTotals() };
        perModelMap.set(mKey, m);
      }
      addTo(m, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, vendor, cost, unknownPricingReason);

      let t = trendMap.get(dKey);
      if (!t) {
        t = { date: dKey, ...emptyTotals() };
        trendMap.set(dKey, t);
      }
      addTo(t, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, vendor, cost, unknownPricingReason);
      addTo(owner, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, vendor, cost, unknownPricingReason);
      if (!background && cost !== undefined && Number.isFinite(cost)) {
        let priced = pricedConvMap.get(e.sessionId);
        if (!priced) {
          priced = { sessionId: e.sessionId, turns: 0, firstInput: e.input, ...emptyTotals() };
          pricedConvMap.set(e.sessionId, priced);
        }
        if (!countedPricedTurn) priced.turns += 1;
        countedPricedTurn = true;
        addTo(priced, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, vendor, cost, undefined);
      }
    }
  }

  const trend = Array.from(trendMap.values()).sort((a, b) => a.date.localeCompare(b.date));
  const topConversations = Array.from(pricedConvMap.values())
    .sort((a, b) => b.cost - a.cost || b.totalTokens - a.totalTokens || a.sessionId.localeCompare(b.sessionId))
    .slice(0, 5);
  const topConversationsByTokens = Array.from(convMap.values())
    .sort((a, b) => b.totalTokens - a.totalTokens || a.sessionId.localeCompare(b.sessionId))
    .slice(0, 5);

  subscription.perRuntime = Array.from(subscriptionPerRuntimeMap.values())
    .sort((a, b) => b.totalTokens - a.totalTokens || a.provider.localeCompare(b.provider));
  subscription.perModel = Array.from(subscriptionPerModelMap.values())
    .sort((a, b) => (
      b.totalTokens - a.totalTokens
      || a.provider.localeCompare(b.provider)
      || a.model.localeCompare(b.model)
    ));
  subscription.trend = Array.from(subscriptionTrendMap.values())
    .sort((a, b) => a.date.localeCompare(b.date));

  return {
    today,
    thisWeek,
    thisMonth,
    perVendor: Array.from(perVendorMap.values()).sort((a, b) => b.cost - a.cost),
    perModel: Array.from(perModelMap.values()).sort((a, b) => b.cost - a.cost),
    trend,
    topConversations,
    topConversationsByTokens,
    subscription,
    background: BACKGROUND_USAGE_KINDS.flatMap((kind) => backgroundMap.get(kind) ?? []),
    generatedAt: now.toISOString(),
  };
}

export interface UsageRangeOptions {
  dateFrom: string;
  dateTo: string;
  /** Dashboard only. Keep today, Monday-to-date and month-to-date independent of the detail range. */
  calendarTotals?: true;
}

export type UsageSessionSource = Pick<SessionRepository, "listSessions" | "loadSession">
  & Partial<Pick<SessionRepository, "loadSessionForUsage">>;

interface SessionUsageRow {
  createdAt: number;
  messageId?: string;
  entry: UsageTurnEntry;
}

/** Use outside the main conversations. */
export interface BackgroundUsageSources {
  sideChat?: UsageSessionSource;
  subagent?: UsageSessionSource;
  calls?: Pick<BackgroundUsageLog, "read">;
}

const BACKGROUND_KIND_BY_FUNCTION: Readonly<Record<string, BackgroundUsageKind>> = {
  [MODEL_CALL_FUNCTION_IDS.memoryReview]: "memory",
  [MODEL_CALL_FUNCTION_IDS.compaction]: "compaction",
  [MODEL_CALL_FUNCTION_IDS.suggestedReplies]: "suggestedReplies",
  [MODEL_CALL_FUNCTION_IDS.reviewer]: "permission",
  [MODEL_CALL_FUNCTION_IDS.judge]: "permission",
  [MODEL_CALL_FUNCTION_IDS.selector]: "permission",
  [MODEL_CALL_FUNCTION_IDS.rationaleReview]: "permission",
  [MODEL_CALL_FUNCTION_IDS.workReport]: "workReport",
  [MODEL_CALL_FUNCTION_IDS.plugin]: "plugin",
  [MODEL_CALL_FUNCTION_IDS.usageSummary]: "usageSummary",
};

type SessionUsageIndex = Map<string, { version: string; rows: SessionUsageRow[] }>;
const sessionUsageCache = new WeakMap<UsageSessionSource, SessionUsageIndex>();

function validTokens(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function savedModelUsage(summary: Record<string, unknown>): ModelUsageSegment[] {
  return Array.isArray(summary.usageByModel) ? summary.usageByModel.filter(
    (item): item is ModelUsageSegment => isRecord(item) && typeof item.vendorProvider === "string"
      && typeof item.vendorModel === "string" && isRecord(item.tokenUsage)
      && validTokens(item.tokenUsage.inputTokens) && validTokens(item.tokenUsage.outputTokens),
  ) : [];
}

function toUsageTurn(sessionId: string, timestamp: string, summary: Record<string, unknown>): UsageTurnEntry {
  const route = typeof summary.vendorProvider === "string" && typeof summary.vendorModel === "string"
    ? `${summary.vendorProvider}/${summary.vendorModel}`
    : undefined;
  const segments = savedModelUsage(summary);
  const cacheReadTokens = validTokens(summary.cacheReadTokens) ? summary.cacheReadTokens : 0;
  const cacheWriteTokens = validTokens(summary.cacheWriteTokens) ? summary.cacheWriteTokens : 0;
  const tokenUsage = !segments.length && !Array.isArray(summary.subscriptionUsage)
    && validTokens(summary.freshInputTokens) && validTokens(summary.tokensOut)
    && (summary.usageReported === true || (summary.usageReported === undefined
      && summary.freshInputTokens + summary.tokensOut + cacheReadTokens + cacheWriteTokens > 0))
    ? { inputTokens: summary.freshInputTokens + cacheReadTokens + cacheWriteTokens,
        outputTokens: summary.tokensOut, cacheReadTokens, cacheWriteTokens }
    : undefined;
  const pricing = isRecord(summary.modelSettings) ? parseResolvedModelPricing(summary.modelSettings.pricing) : undefined;
  return {
    timestamp, sessionId, type: "turn", route, tokenUsage, usageByModel: segments.map((segment) => ({
      ...segment,
      tokenUsage: normalizeAiSdkUsageForCost(segment.tokenUsage, segment.vendorProvider),
    })),
    ...(pricing ? { modelSettings: { pricing } } : {}),
    subscriptionUsage: summary.subscriptionUsage,
  };
}

function backgroundCallEntry(row: BackgroundUsageRow): UsageTurnEntry {
  return {
    ...toUsageTurn("", row.at, {
      ...(row.usage ? { usageByModel: [row.usage] } : {}),
      ...(row.subscription ? { subscriptionUsage: [row.subscription] } : {}),
    }),
    background: BACKGROUND_KIND_BY_FUNCTION[row.kind] ?? "other",
  };
}

async function sessionUsageRows(sessions: UsageSessionSource, cache: SessionUsageIndex, id: string): Promise<SessionUsageRow[]> {
  const cached = cache.get(id);
  let loaded: Awaited<ReturnType<SessionRepository["loadSessionForUsage"]>>;
  try {
    if (sessions.loadSessionForUsage) {
      loaded = await sessions.loadSessionForUsage(id, cached?.version);
    } else {
      const messages = sessions.loadSession(id);
      loaded = messages && { messages };
    }
  } catch (error) {
    cache.delete(id);
    if (!isSessionIoError(error)) throw error;
    return [];
  }
  if (loaded === "unchanged") {
    if (!cached) throw new Error("Missing usage rows for unchanged session");
    return cached.rows;
  }
  cache.delete(id);
  if (loaded === null) return [];
  const rows: SessionUsageRow[] = [];
  for (const message of loaded.messages) {
    if (!isRecord(message) || message.role !== "assistant" || !isRecord(message.meta)) continue;
    const { createdAt, messageId, turnSummary } = message.meta;
    if (!validTokens(createdAt) || !isRecord(turnSummary)) continue;
    const ts = new Date(createdAt);
    if (!Number.isFinite(ts.getTime())) continue;
    rows.push({
      createdAt,
      messageId: typeof messageId === "string" ? messageId : undefined,
      entry: toUsageTurn(id, ts.toISOString(), turnSummary),
    });
  }
  if (loaded.version) cache.set(id, { version: loaded.version, rows });
  return rows;
}

async function collectSessionUsage(
  sessions: UsageSessionSource,
  inRange: (at: Date) => boolean,
  counted: Set<string>,
  background?: BackgroundUsageKind,
): Promise<UsageTurnEntry[]> {
  const entries: UsageTurnEntry[] = [];
  let listed: ReturnType<UsageSessionSource["listSessions"]>;
  try {
    listed = sessions.listSessions({ kind: "all" });
  } catch (error) {
    if (!(error instanceof InvalidSessionFilenameError) && !isSessionIoError(error)) throw error;
    return entries;
  }
  const cache: SessionUsageIndex = sessionUsageCache.get(sessions) ?? new Map();
  sessionUsageCache.set(sessions, cache);
  const listedIds = new Set(listed.map(({ id }) => id));
  for (const id of cache.keys()) if (!listedIds.has(id)) cache.delete(id);
  for (const { id } of listed) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    // Reapply local dates and cross-session deduplication in the current listing order.
    for (const { createdAt, messageId, entry } of await sessionUsageRows(sessions, cache, id)) {
      if (!inRange(new Date(createdAt))) continue;
      if (messageId) {
        if (counted.has(messageId)) continue;
        counted.add(messageId);
      }
      entries.push(background ? { ...entry, background } : entry);
    }
  }
  return entries;
}

export async function getUsageRange(
  sessions: UsageSessionSource,
  opts: UsageRangeOptions,
  now: Date = new Date(),
  background: BackgroundUsageSources = {},
): Promise<UsageSummary> {
  const calendar = opts.calendarTotals === true;
  const today = localDateKey(now);
  const monday = localMondayWeekStartKey(now);
  const month = localMonthStartKey(now);
  const inRange = (at: Date): boolean => {
    const date = localDateKey(at);
    return (date >= opts.dateFrom && date <= opts.dateTo) || (calendar && date <= today && (date >= monday || date >= month));
  };
  // A side chat or subagent that starts from copied messages keeps their ids; the main conversations are read first and count them.
  const counted = new Set<string>();
  const entries = await collectSessionUsage(sessions, inRange, counted);
  for (const kind of ["sideChat", "subagent"] as const) {
    const source = background[kind];
    if (source) entries.push(...await collectSessionUsage(source, inRange, counted, kind));
  }
  for (const row of await background.calls?.read() ?? []) {
    if (inRange(new Date(row.at))) entries.push(backgroundCallEntry(row));
  }
  // Unsaved sessions and turns without summaries have no measurable usage.
  return { ...computeUsageSummary(entries, now, calendar ? opts : undefined), auditIncomplete: true };
}

export function computeMonthlyProjection(trend: UsageTrendPoint[]): number | undefined {
  const dailyAverage = averageDailyCost(trend);
  if (dailyAverage === undefined) return undefined;
  const projection = dailyAverage * 30;
  return Number.isFinite(projection) ? projection : undefined;
}

export function getUsageSummary(
  sessions: UsageSessionSource,
  days: number = 60,
  now: Date = new Date(),
  background?: BackgroundUsageSources,
): Promise<UsageSummary> {
  const today = localDateKey(now);
  return getUsageRange(sessions, { dateFrom: shiftLocalDateKey(today, -days), dateTo: today }, now, background);
}
