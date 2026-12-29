import { test, expect } from "@playwright/test";
import { closeSync, openSync, statSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { buildLlmSettings, launchSeededElectron, teardownSeededElectron } from "./seeded-electron.js";

test("scrolls beyond the retained history in both directions without modifying the transcript", async () => {
  test.setTimeout(90_000);
  const sessionId = "b4000000-2222-4000-8000-000000000001";
  const turns = 8192;
  const sessionPath = (home: string) => join(home, "sessions", `${sessionId}.jsonl`);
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
      // A 128 MiB history with short visible messages. JSON whitespace keeps each turn at 16 KiB.
      const fd = openSync(sessionPath(home), "wx");
      try {
        for (let i = 0; i < turns; i++) {
          const question = JSON.stringify({ role: "user", content: `Question ${i}`, meta: { messageId: `q${i}` } });
          const answer = JSON.stringify({ role: "assistant", content: `Summary ${i}`, meta: { messageId: `a${i}` } });
          const pair = `${question}\n${answer}`.padEnd(16 * 1024 - 1);
          writeSync(fd, `${pair}\n`);
        }
      } finally {
        closeSync(fd);
      }
      writeFileSync(join(home, "sessions", `${sessionId}.meta.json`), JSON.stringify({ sessionKind: "main", title: "Older turns" }));
      original = version(home);
    },
  });
  try {
    const { page } = ctx;
    await page.getByTestId(`sidebar-session-${sessionId}`).click({ timeout: 20_000 });
    const latest = page.getByText(`Summary ${turns - 1}`, { exact: true });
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
