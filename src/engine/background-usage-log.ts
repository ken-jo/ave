import { createSerialQueue } from "../lib/serial-queue.js";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SettingsService } from "../data/settings-store.js";
import { createLogger } from "../lib/logger.js";
import { appendJsonlCapped } from "../memory/capped-jsonl.js";
import { resolveContextWindowForRoute } from "../shared/context-budget.js";
import { isRecord } from "../shared/is-record.js";
import type { ModelUsageSegment, ResolvedModelPricing } from "../shared/model-pricing.js";
import { resolvePricingOverrides } from "../shared/pricing-overrides.js";
import type { SubscriptionUsageTelemetry } from "../shared/subscription-runtime.js";
import type { BackgroundCall } from "./background-usage.js";
import { resolveModelPricing, servedPricingRoute } from "./llm/pricing.js";
import type { LLMVendor, TokenUsage } from "./llm/types.js";

// Append-only record of the model calls Ave makes on its own. A row holds the time, the call class, the model, token counts and the
// price of that moment; never text, a conversation id, a name or a path. Deleting a conversation therefore leaves it alone.

const log = createLogger("background-usage");

/** Rows are about 300 bytes, so this keeps tens of thousands of recent calls. */
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;

export interface BackgroundUsageRow {
  v: 1;
  at: string;
  kind: string;
  usage?: ModelUsageSegment;
  subscription?: SubscriptionUsageTelemetry;
}

export class BackgroundUsageLog {
  private readonly enqueue = createSerialQueue();

  constructor(private readonly options: {
    dir: string;
    settings: Pick<SettingsService, "get">;
    maxBytes?: number;
    now?: () => Date;
  }) {}

  private get path(): string {
    return join(this.options.dir, "background.jsonl");
  }

  record(call: BackgroundCall): void {
    const row: BackgroundUsageRow = {
      v: 1,
      at: (this.options.now?.() ?? new Date()).toISOString(),
      kind: call.kind,
      ...(call.subscription ? { subscription: call.subscription } : { usage: this.pricedUsage(call) }),
    };
    // One append at a time keeps call order and rotation apart from other writes; the disk is an external boundary.
    void this.enqueue(async () => {
      try {
        await mkdir(this.options.dir, { recursive: true, mode: 0o700 });
        await appendJsonlCapped(this.path, [row], this.options.maxBytes ?? DEFAULT_MAX_BYTES);
      } catch (error) {
        log.warn("background model call not recorded: %s", (error as NodeJS.ErrnoException).code ?? "error");
      }
    });
  }

  /** The retained rows, oldest first. A torn line (a crash mid-append) carries no usable row. */
  async read(): Promise<BackgroundUsageRow[]> {
    await this.enqueue.flush();
    let text = "";
    try {
      text = await readFile(this.path, "utf-8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") log.warn("background usage not readable: %s", code ?? "error");
    }
    const rows: BackgroundUsageRow[] = [];
    for (const line of text.split("\n")) {
      if (!line) continue;
      try {
        const row: unknown = JSON.parse(line);
        if (isRecord(row) && row.v === 1 && typeof row.at === "string" && typeof row.kind === "string") {
          rows.push(row as unknown as BackgroundUsageRow);
        }
      } catch {
        // Skipped; see above.
      }
    }
    return rows;
  }

  private pricedUsage({ vendor, model, usage, ...call }: BackgroundCall): ModelUsageSegment {
    // Some transports report a missing count as zero; a call that read and wrote nothing did not happen.
    if (!usage || (usage.inputTokens === 0 && usage.outputTokens === 0)) {
      return { vendorProvider: vendor, vendorModel: model, tokenUsage: { inputTokens: 0, outputTokens: 0 }, pricing: { source: "unknown" } };
    }
    const { servedRoute, cacheWrite1hTokens: _lifetime, ...tokenUsage } = usage;
    return { vendorProvider: vendor, vendorModel: model, tokenUsage, pricing: this.price(vendor, model, servedRoute, call.llm) };
  }

  private price(vendor: LLMVendor, model: string, servedRoute: TokenUsage["servedRoute"], route: BackgroundCall["llm"]): ResolvedModelPricing {
    const llm = (typeof route === "function" ? route() : route) ?? this.options.settings.get("llm");
    const { baseUrl, reportedPricing, reportedPricingEndpoint } = resolveContextWindowForRoute(
      { ...llm, provider: vendor }, this.options.settings.get("marketplace").installedProviderPresets, model,
    );
    return resolveModelPricing(vendor, model, resolvePricingOverrides(llm.pricingOverrides), {
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      ...(reportedPricing !== undefined ? { reported: reportedPricing } : {}),
      ...(reportedPricingEndpoint !== undefined ? { reportedAt: reportedPricingEndpoint } : {}),
      ...(servedRoute !== undefined ? { served: servedPricingRoute(servedRoute, baseUrl) } : {}),
    });
  }
}
