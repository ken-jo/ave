import { test, expect } from "@playwright/test";
import { statSync } from "node:fs";
import { generate, MIB, SESSION_ID, sessionPath, STRIDE } from "../../../scripts/perf/transcript-scale/fixture.js";
import { buildLlmSettings, launchSeededElectron, teardownSeededElectron } from "./seeded-electron.js";

test("scrolls beyond the retained history in both directions without modifying the transcript", async () => {
  test.setTimeout(90_000);
  const size = 128;
  const turns = size * MIB / STRIDE;
  const version = (home: string) => {
    const file = statSync(sessionPath(home), { bigint: true });
    return [file.ino, file.size, file.mtimeNs];
  };
  let original: bigint[] = [];
  const ctx = await launchSeededElectron({
    settings: buildLlmSettings("openai-compatible", "history-navigation"),
    historyRows: [{ role: "user", content: "Start here" }],
    seedApiKey: true,
    prepareHome(home) {
      generate(home, size);
      original = version(home);
    },
  });
  try {
    const { page } = ctx;
    await page.getByTestId("sidebar-session-" + SESSION_ID).click({ timeout: 20_000 });
    const latest = page.getByText("Summary " + (turns - 1), { exact: true });
    await expect(latest).toBeAttached({ timeout: 20_000 });
    const viewport = page.locator(".ave-chat-scroll [data-radix-scroll-area-viewport]").last();
    const later = page.getByTestId("load-later-messages");
    const move = (direction: number) => viewport.evaluate((el, deltaY) => {
      el.scrollTop = deltaY < 0 ? 0 : el.scrollHeight;
      el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY }));
    }, direction);
    // Follow the actual viewport through enough complete turns to evict the newest historical page.
    await expect.poll(async () => {
      await move(-500);
      const texts = await viewport.getByTestId("assistant-message-body").allTextContents();
      return await later.count() === 1 && texts.some(text => {
        const number = text.match(/Summary (\d+)/);
        return number && Number(number[1]) < turns - 160;
      });
    }, { intervals: [180], timeout: 20_000 }).toBe(true);
    await expect.poll(async () => {
      await move(500);
      return await later.count() === 0 && await latest.count() === 1;
    }, { intervals: [180], timeout: 20_000 }).toBe(true);
    expect(version(ctx.aveHome)).toEqual(original);
  } finally {
    await teardownSeededElectron(ctx);
  }
});
