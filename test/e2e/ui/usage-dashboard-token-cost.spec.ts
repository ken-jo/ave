import fs from "node:fs";
import path from "node:path";
import { test, expect } from "./fixtures.js";
import { buildLlmSettings, builtMainExists, launchSeededElectron, teardownSeededElectron,
} from "./seeded-electron.js";
import { closeInlineSettings, openInlineSettings } from "./inline-settings.js";
import { makeTestT } from "./i18n.js";

// Bind assertions to the Korean locale seeded by the independent harness.
const t = makeTestT("ko");

/** Usage is read from the turns saved with a conversation: one priced across two providers, one saved before routes were recorded. */
function mixedProviderRows(now: number) {
  const turn = { turnDurationMs: 1, toolCount: 0, cumulativeToolMs: 0 };
  return [
    { index: 0, role: "user", content: "사용량 대시보드 e2e", createdAt: now },
    { index: 1, role: "assistant", content: "mixed provider historical turn", createdAt: now, turnSummary: {
      ...turn, tokensIn: 53_000, freshInputTokens: 47_000, tokensOut: 6300, cacheReadTokens: 5000, cacheWriteTokens: 1000,
      vendorProvider: "openai", vendorModel: "gpt-5.4-mini",
      usageByModel: [
        {
          vendorProvider: "claude", vendorModel: "claude-sonnet-4-6",
          pricing: { source: "model-catalog", rates: { inputPer1M: 3, outputPer1M: 15 } },
          tokenUsage: { inputTokens: 30_000, outputTokens: 5000, cacheReadTokens: 4000, cacheWriteTokens: 1000 },
        },
        {
          vendorProvider: "openai", vendorModel: "gpt-5.4-mini",
          pricing: { source: "model-catalog", rates: { inputPer1M: 0.75, outputPer1M: 4.5 } },
          tokenUsage: { inputTokens: 23_000, outputTokens: 1300, cacheReadTokens: 1000 },
        },
      ],
    } },
    { index: 2, role: "user", content: "legacy request", createdAt: now },
    { index: 3, role: "assistant", content: "unknown cost historical turn", createdAt: now, turnSummary: {
      ...turn, tokensIn: 10_000, freshInputTokens: 9500, tokensOut: 1000, cacheReadTokens: 500,
    } },
  ];
}

test.describe("usage dashboard token cost e2e", () => {
  test.skip(
    !builtMainExists(),
    "dist/src/main/main.js not built; run bun run build first",
  );

  test("recorded request prices survive a correction change in display and CSV", async () => {
    const now = Date.now();
    const pricing = { source: "user", rates: { inputPer1M: 1, outputPer1M: 0 } };
    const usageByModel = [{
      vendorProvider: "openai", vendorModel: "gpt-5.4",
      tokenUsage: { inputTokens: 100_000, outputTokens: 0 }, pricing,
    }];
    const settings = buildLlmSettings("openai", "gpt-5.4");
    (settings.llm as Record<string, unknown>).pricingOverrides = [
      { vendor: "openai", model: "gpt-5.4", inputPer1M: 10, outputPer1M: 0 },
    ];
    const ctx = await launchSeededElectron({
      settings,
      historyRows: [
        { index: 0, role: "user", content: "historical request", createdAt: now },
        { index: 1, role: "assistant", content: "completed request", createdAt: now, turnSummary: {
          turnDurationMs: 1, toolCount: 0, cumulativeToolMs: 0,
          tokensIn: 100_000, freshInputTokens: 100_000, tokensOut: 0,
          vendorProvider: "openai", vendorModel: "gpt-5.4", usageByModel,
        } },
      ],
    });
    try {
      const badge = ctx.page.getByTestId("token-cost-badge");
      await badge.click();
      await expect(badge).toContainText("$0.100");
      const settingsPage = await openInlineSettings(ctx.app, ctx.page, "usage");
      const csvPath = path.join(ctx.tempHome, "recorded-cost.csv");
      try {
        const row = settingsPage.locator("table").filter({ hasText: t("usageDashboard.colVendor") }).first().locator("tbody tr");
        await expect(row.filter({ hasText: "openai" })).toContainText("$0.100");
        await ctx.app.evaluate(({ dialog }, filePath) => {
          dialog.showSaveDialog = async () => ({ canceled: false, filePath });
        }, csvPath);
        await settingsPage.getByRole("button", { name: t("usageDashboard.exportCsv"), exact: true }).click();
        await expect.poll(() => fs.existsSync(csvPath)).toBe(true);
        const csvRows = fs.readFileSync(csvPath, "utf-8").trim().split("\n");
        expect(Number(csvRows[1].split(",")[8])).toBe(0.1);
        await ctx.page.screenshot({ path: test.info().outputPath("recorded-prices.png") });
      } finally {
        await closeInlineSettings(ctx.app, settingsPage);
      }
    } finally {
      await teardownSeededElectron(ctx);
    }
  });

  test("historical mixed-provider rows keep their provider pricing and unknown-cost rows stay unknown", async () => {
    const ctx = await launchSeededElectron({
      sessionTitle: "usage dashboard token cost",
      historyRows: mixedProviderRows(Date.now()),
    });

    try {
      const settingsPage = await openInlineSettings(
        ctx.app,
        ctx.page,
        "usage",
      );
      try {
        await expect(settingsPage.getByTestId("usage-dashboard")).toBeVisible(
          {
            timeout: 10_000,
          },
        );
        await expect(
          settingsPage.getByText(t("usageDashboard.perVendor")),
        ).toBeVisible();

        const vendorTableRows = settingsPage
          .locator("table")
          .filter({ hasText: t("usageDashboard.colVendor") })
          .first()
          .locator("tbody tr");
        const claudeRow = vendorTableRows.filter({ hasText: "claude" });
        const openaiRow = vendorTableRows.filter({ hasText: "openai" });
        const unknownRow = vendorTableRows.filter({ hasText: "unknown" });

        await expect(claudeRow).toContainText("claude");
        await expect(claudeRow).not.toContainText(
          t("tokenCostBadge.pricingUnknownLabel"),
        );
        await expect(openaiRow).toContainText("openai");
        await expect(openaiRow).not.toContainText(
          t("tokenCostBadge.pricingUnknownLabel"),
        );

        await expect(unknownRow).toContainText("unknown");
        await expect(unknownRow).toContainText(
          t("usageDashboard.unknownCostTurns", { base: t("be_costEstimator.costUnknown"), turns: "1" }),
        );
        await expect(unknownRow).toContainText(t("pricing.legacyRouteUnrecorded"));
        await expect(settingsPage.getByText(t("usageDashboard.unpricedRequestsExcluded", { count: 1 }))).toBeVisible();

        await expect(
          settingsPage.getByText("claude-sonnet-4-6"),
        ).toBeVisible();
        await expect(settingsPage.getByText("gpt-5.4-mini").first()).toBeVisible();
      } finally {
        await closeInlineSettings(ctx.app, settingsPage);
      }
    } finally {
      await teardownSeededElectron(ctx);
    }
  });
});
