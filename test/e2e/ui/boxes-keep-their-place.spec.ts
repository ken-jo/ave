/** Parts of a turn that are there only while something runs must not move what the person reads. */
import { test, expect, type Page } from "@playwright/test";
import { TEST_IDS, testIdSelector } from "../../../src/shared/test-ids.js";
import { buildLlmSettings, launchSeededElectron, setWindowSize, teardownSeededElectron, type SeededElectronContext } from "./seeded-electron.js";

const ANSWER = `The build is ready. ${"An unbroken path such as C:/work/".concat("a".repeat(160))} 한국어 문장은 낱말 사이에서 줄이 바뀝니다.`;
const TOOL = { name: "run_shell", groupId: "g1", toolUseId: "t1", displayOrder: 0 };

type Box = { x: number; y: number; width: number; height: number };

const last = (boxes: Box[]): Box => boxes[boxes.length - 1];

/** Sends events to the renderer and returns the box of `selector` on every frame of the next half second. */
async function boxesAfter(page: Page, events: Record<string, unknown>[], selector: string): Promise<Box[]> {
  return page.evaluate(async ({ events, selector }) => {
    const emit = (window as unknown as { __aveChatStream: { _emit: (event: unknown) => void } }).__aveChatStream._emit;
    for (const event of events) emit({ streamId: 1, ...event });
    const boxes: { x: number; y: number; width: number; height: number }[] = [];
    const end = performance.now() + 500;
    while (performance.now() < end) {
      await new Promise(requestAnimationFrame);
      const element = [...document.querySelectorAll(selector)].at(-1);
      if (!element) continue;
      const { x, y, width, height } = element.getBoundingClientRect();
      boxes.push({ x, y, width, height });
    }
    if (!boxes.length) throw new Error(`nothing matched ${selector}`);
    return boxes;
  }, { events, selector });
}

async function launch(): Promise<SeededElectronContext> {
  const ctx = await launchSeededElectron({
    settings: buildLlmSettings("openai", "gpt-5.4-mini"),
    sessionTitle: "boxes",
    historyRows: [{ index: 0, role: "user", content: "Build it.", createdAt: Date.now() - 1000 }],
  });
  await setWindowSize(ctx.app, 1100, 900);
  await ctx.page.locator(testIdSelector(TEST_IDS.composer)).first().waitFor({ state: "visible", timeout: 20_000 });
  await ctx.page.waitForFunction(() =>
    typeof (window as unknown as { __aveChatStream?: { _emit?: unknown } }).__aveChatStream?._emit === "function");
  // A turn the host started: the window now counts it as running until `done`.
  await boxesAfter(ctx.page, [{ type: "user_message", text: "Go on.", hostSubmitted: true }], '[data-testid="user-message-bubble"]');
  await ctx.page.getByTestId("work-group").waitFor();
  return ctx;
}

const answer = '[data-testid="assistant-message-body"]';

test("an answer and the message field keep their boxes", async () => {
  const ctx = await launch();
  try {
    const { page } = ctx;
    const writing = last(await boxesAfter(page, [{ type: "text_delta", text: ANSWER }], answer));
    expect(writing.height).toBeGreaterThan(0);
    const closed = await boxesAfter(page, [
      { type: "assistant_round", roundIndex: 0, text: ANSWER, stopReason: "end_turn", hasToolCalls: false },
      { type: "done" },
    ], answer);
    await expect(page.getByTestId("turn-action-place")).toHaveCount(0);
    for (const box of closed) expect(box).toEqual(writing);

    const field = page.locator('[data-composer-surface="main"] textarea').first();
    await field.fill("");
    await field.evaluate((el: HTMLTextAreaElement) => {
      const sizes: number[][] = [];
      (window as unknown as { __fieldSizes: number[][] }).__fieldSizes = sizes;
      const watch = () => { sizes.push([el.clientWidth, el.getBoundingClientRect().height]); requestAnimationFrame(watch); };
      watch();
    });
    for (const lines of [2, 3, 4]) {
      await field.fill(Array.from({ length: lines }, (_, n) => `line ${n}`).join("\n"));
      await page.waitForTimeout(400);
    }
    const sizes = await page.evaluate(() => (window as unknown as { __fieldSizes: number[][] }).__fieldSizes);
    // No scrollbar at any time, also not while the field grows.
    expect(new Set(sizes.map(([width]) => width)).size).toBe(1);
    expect(await field.evaluate((el) => el.style.overflowY)).toBe("");
  } finally {
    await teardownSeededElectron(ctx);
  }
});

test("a running tool row keeps its box while it enters and prints, and the answer after it while it closes", async () => {
  const ctx = await launch();
  try {
    const { page } = ctx;
    const row = '[data-testid="tool-row-header"]';
    const first = { ...TOOL, groupId: "g0", toolUseId: "t0" };
    await boxesAfter(page, [
      { type: "tool_start", ...first, input: { command: "bun install" } },
      { type: "tool_end", ...first, result: "ok", isError: false, durationMs: 900 },
      { type: "assistant_round", roundIndex: 0, text: "First the packages.", stopReason: "tool_use", hasToolCalls: true },
    ], row);
    const started = await boxesAfter(page, [{ type: "tool_start", ...TOOL, input: { command: "bun run build" } }], row);
    const rest = last(started);
    // A scrollbar that comes for the time of the row's entrance takes its width.
    for (const box of started) expect(box.width).toBe(rest.width);
    // The entrance does not move here, so look at its cause too: a group that can scroll gets that scrollbar.
    expect(await page.getByTestId("work-group").last().evaluate((el) => getComputedStyle(el).overflowY)).toBe("visible");

    const printing = await boxesAfter(page, [
      { type: "tool_output", groupId: TOOL.groupId, toolUseId: TOOL.toolUseId, text: `${"x".repeat(900)}\nlast line\n` },
    ], row);
    await expect(page.getByTestId("tool-live-line")).toHaveText("last line");
    for (const box of printing) expect(box).toEqual(rest);
    for (const box of await boxesAfter(page, [
      { type: "tool_output", groupId: TOOL.groupId, toolUseId: TOOL.toolUseId, text: "y".repeat(900) },
    ], row)) expect(box).toEqual(rest);

    const writing = last(await boxesAfter(page, [
      { type: "tool_end", ...TOOL, result: "ok", isError: false, durationMs: 900 },
      { type: "assistant_round", roundIndex: 1, text: "", stopReason: "tool_use", hasToolCalls: true },
      { type: "text_delta", roundIndex: 2, text: ANSWER },
    ], answer));
    for (const box of await boxesAfter(page, [
      { type: "assistant_round", roundIndex: 2, text: ANSWER, stopReason: "end_turn", hasToolCalls: false },
    ], answer)) expect(box).toEqual(writing);
  } finally {
    await teardownSeededElectron(ctx);
  }
});

test("a tool row keeps its height and its right end when its verdict arrives", async () => {
  const ctx = await launch();
  try {
    const { page } = ctx;
    const row = '[data-testid="tool-row-header"]';
    const end = `${row} > span:last-child`;
    const verdict = (tool: typeof TOOL) => ({
      type: "permission_review", ...tool, reviewStatus: "needs_approval", toolCategory: "shell", source: "builtin", verdictLevel: "high",
    });
    // Too narrow for the whole verdict beside the name, the state and the time.
    await setWindowSize(ctx.app, 420, 900);
    const single = { ...TOOL, groupId: "g0", toolUseId: "t0" };
    const singleRow = last(await boxesAfter(page, [{ type: "tool_start", ...single, input: { command: "bun install" } }], row));
    const singleEnd = last(await boxesAfter(page, [], end));
    expect(last(await boxesAfter(page, [verdict(single)], row))).toEqual(singleRow);
    await expect(page.getByTestId("permission-review-status-card")).toBeVisible();
    expect(last(await boxesAfter(page, [], end))).toEqual(singleEnd);

    const other = { ...TOOL, toolUseId: "t2", displayOrder: 1 };
    await boxesAfter(page, [
      { type: "tool_end", ...single, result: "ok", isError: false, durationMs: 900 },
      { type: "assistant_round", roundIndex: 0, text: "First the packages.", stopReason: "tool_use", hasToolCalls: true },
      { type: "tool_start", ...TOOL, input: { command: "bun run build" } },
      { type: "tool_start", ...other, input: { command: "bun run test" } },
    ], '[data-testid="work-group"]');
    await page.locator("button").filter({ hasText: "0/2" }).last().click();
    const below = last(await boxesAfter(page, [], row));
    const ends = last(await boxesAfter(page, [], end));
    // The verdict is for the first row; the one below it stays where it is.
    expect(last(await boxesAfter(page, [verdict(TOOL)], row))).toEqual(below);
    expect(last(await boxesAfter(page, [verdict(other)], end))).toEqual(ends);
    await expect(page.getByTestId("permission-review-status-card")).toHaveCount(3);
  } finally {
    await teardownSeededElectron(ctx);
  }
});
