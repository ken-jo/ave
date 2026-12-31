import { writeFileSync } from "node:fs";
import { createCoreChannels, createCoreCommands } from "../core-command.js";
import { askSavePath } from "../core-dialogs.js";
import { ipcMain } from "electron";
import { UNAUTHORIZED_FRAME, admitHostRendererSender } from "../gated.js";
import { CHANNELS } from "../../contract/app-contract.js";
import type { IpcDeps } from "../types.js";
import type { UsageRangeOptions } from "../../engine/usage-stats.js";
import { handleUsageRange, handleUsageDailySummary, type UsageDailySummaryInput } from "../handlers/usage.js";
import { resolvePricingOverrides, type PricingOverride } from "../../shared/pricing-overrides.js";

export function registerUsageHandlers(deps: IpcDeps): void {
  const commands = createCoreCommands();
  const { handleCall } = createCoreChannels(commands);
  const pricingOverrides = () => deps.settingsService.get("llm")?.pricingOverrides;

  handleCall(CHANNELS.usage.range, ["opts"], ({ opts }: { opts: UsageRangeOptions }) => {
    return handleUsageRange(deps.memoryManager.sessions, opts, deps.backgroundUsage);
  });

  // Resolve shared pricing corrections in the core, where environment overrides are authoritative.
  handleCall(CHANNELS.usage.pricingOverrides, [], (): readonly PricingOverride[] => {
    return resolvePricingOverrides(pricingOverrides());
  });

  handleCall(CHANNELS.usage.dailySummary, ["input"], ({ input }: { input: UsageDailySummaryInput }) => {
    return handleUsageDailySummary(deps.conversationLoop, input);
  });

  const exportCsv = commands.command(CHANNELS.usage.exportCsv, async ({ rows, windowId }: { rows: Array<Record<string, string | number>>; windowId?: number }) => {
    const filePath = await askSavePath({ defaultPath: "ave-usage.csv", filters: [{ name: "CSV", extensions: ["csv"] }] }, windowId);
    if (!filePath) return { ok: false, canceled: true };
    const headers = [
      "date",
      "vendor",
      "model",
      "inputTokens",
      "outputTokens",
      "cacheReadTokens",
      "cacheWriteTokens",
      "totalTokens",
      "cost",
      "unknownCostTurns",
      "endpointPriceUnavailableTurns",
      "legacyRouteUnrecordedTurns",
      "auditIncomplete",
    ];
    const lines = [
      headers.join(","),
      ...rows.map((row) => headers.map((header) => {
        const value = row[header];
        return typeof value === "number" ? String(value) : `"${String(value ?? "").replaceAll('"', '""')}"`;
      }).join(",")),
    ];
    writeFileSync(filePath, lines.join("\r\n"), "utf-8");
    return { ok: true, filePath };
  });
  ipcMain.handle(CHANNELS.usage.exportCsv, async (e, rows: Array<Record<string, string | number>>) => {
    if (!admitHostRendererSender(e, CHANNELS.usage.exportCsv)) return UNAUTHORIZED_FRAME;
    const { BaseWindow } = await import("electron");
    return exportCsv({ rows, windowId: BaseWindow.getFocusedWindow()?.id });
  });
}
