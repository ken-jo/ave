import { test, expect, type Page } from "@playwright/test";
import {
  buildLlmSettings,
  builtMainExists,
  launchSeededElectron,
  teardownSeededElectron,
  type SeededElectronContext,
} from "./seeded-electron";

type StarredEntry = { sessionId: string; messageIndex: number; role: string; text: string };

function starredList(page: Page): Promise<StarredEntry[]> {
  return page.evaluate(() =>
    (window as unknown as { aveApi: { starredList: () => Promise<StarredEntry[]> } }).aveApi.starredList(),
  );
}

test.describe("pinned message toggle", () => {
  test.skip(!builtMainExists(), "dist/src/main/main.js not built; run bun run build first");

  let ctx: SeededElectronContext | null = null;

  test.afterEach(async () => {
    if (ctx) await teardownSeededElectron(ctx);
    ctx = null;
  });

  test("pins a finished assistant turn and unpins it again", async () => {
    const now = Date.now();
    ctx = await launchSeededElectron({
      settings: buildLlmSettings("openai", "gpt-5.4-mini"),
      sessionTitle: "pinned toggle",
      historyRows: [
        { index: 0, role: "user", content: "Name one prime number.", createdAt: now - 2_000 },
        { index: 1, role: "assistant", content: "Seven is a prime number.", createdAt: now - 1_000 },
      ],
      userDataPrefix: "ave-pin-toggle-user-data-",
      homePrefix: "ave-pin-toggle-home-",
    });
    const { page } = ctx;

    await expect(page.getByText("Seven is a prime number.")).toBeVisible({ timeout: 20_000 });
    const pin = page.getByTestId("turn-pin-button").first();
    await expect(pin).toBeVisible();
    await expect(pin).toHaveAccessibleName("핀 고정");
    await expect(pin).toHaveAttribute("aria-pressed", "false");
    const fork = page.getByRole("button", { name: "대화 분기", exact: true });
    await expect(fork).toBeVisible();
    for (const button of [fork, pin]) {
      const box = await button.boundingBox();
      expect(box?.width).toBeGreaterThanOrEqual(24);
      expect(box?.height).toBeGreaterThanOrEqual(24);
    }
    const icon = pin.locator("svg");
    await expect(icon).not.toHaveClass(/fill-emphasis/);
    expect(await starredList(page)).toEqual([]);

    await pin.click();
    await expect(pin).toHaveAttribute("aria-pressed", "true");
    await expect(pin).toHaveAccessibleName("핀 고정");
    await expect(icon).toHaveClass(/fill-emphasis/);
    await expect.poll(async () => (await starredList(page)).map((entry) => entry.text))
      .toEqual([expect.stringContaining("Seven is a prime number.")]);

    await fork.focus();
    await page.keyboard.press("Tab");
    await expect(pin).toBeFocused();
    await page.keyboard.press("Space");
    await expect(pin).toHaveAttribute("aria-pressed", "false");
    await expect(icon).not.toHaveClass(/fill-emphasis/);
    await expect.poll(async () => (await starredList(page)).length).toBe(0);
  });
});
