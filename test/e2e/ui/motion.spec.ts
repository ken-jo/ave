/**
 * Motion foundations in the running app (docs/DESIGN.md, Motion): a restored chat and the first paint stay still, each
 * Radix surface and the docked panel really animate in and out, every motion finishes inside its budget, and reduced
 * motion leaves the same layout with nothing running but the 1ms exits.
 */
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  buildE2eBaseSettings, builtMainExists, launchSeededElectron, settleSurfaceGuides, setWindowSize, teardownSeededElectron,
  type SeededElectronContext,
} from "./seeded-electron.js";
import { anyByTestId } from "./live-locator.js";
import { sendRendererEvent } from "./renderer-events.js";

const SESSION_ID = "e2000000-bb11-4cc2-8dd3-eeeeeeeeeeee";
/** A second, older conversation, so the session list has something to reorder. */
const OLDER_ID = "e2000001-bb11-4cc2-8dd3-eeeeeeeeeeee";
/** `--motion-slow` plus four stagger steps: every non-loop animation ends within this of its trigger (Motion R8). */
const MOTION_BUDGET_MS = 416;

let context: SeededElectronContext | undefined;
test.afterEach(async () => {
  if (context) await teardownSeededElectron(context, { terminate: true });
  context = undefined;
});

async function launch(): Promise<Page> {
  const now = Date.now();
  context = await launchSeededElectron({
    settings: { ...buildE2eBaseSettings(true, "en"), system: { sidebarState: "expanded" } },
    sessionId: SESSION_ID,
    sessionTitle: "Saved motion chat",
    historyRows: Array.from({ length: 50 }, (_, index) => ({
      index, role: index % 2 === 0 ? "user" : "assistant", content: `message ${index}`, createdAt: now - (50 - index) * 1000,
    })),
    prepareHome: (home) => {
        settleSurfaceGuides(home, "work-board-v1");
      mkdirSync(join(home, "work-board"), { recursive: true });
      const at = new Date().toISOString();
      writeFileSync(join(home, "work-board", "board.json"), JSON.stringify({ version: 1, nextId: 2, items: [
        { id: 1, title: "Outline export checklist", status: "planned", priority: "medium", created_at: at, updated_at: at },
      ] }));
      const older = join(home, "sessions", `${OLDER_ID}.jsonl`);
      writeFileSync(older, `${JSON.stringify({ role: "user", content: "An older conversation" })}\n`);
      writeFileSync(join(home, "sessions", `${OLDER_ID}.meta.json`), JSON.stringify({ title: "Older motion chat" }));
      const yesterday = new Date(now - 26 * 60 * 60 * 1000);
      utimesSync(older, yesterday, yesterday);
    },
  });
  await setWindowSize(context.app, 1243, 768);
  const { page } = context;
  await page.getByTestId("composer-textarea").first().waitFor({ timeout: 60_000 });
  await expect(page.locator(":root[data-motion='ready']")).toHaveCount(1);
  return page;
}

/** Non-loop animations still running, as `name@target`. */
function running(page: Page): Promise<string[]> {
  return page.evaluate(() => document.getAnimations()
    .filter((animation) => animation.playState === "running" && animation.effect?.getTiming().iterations !== Infinity)
    .map((animation) => {
      const name = (animation as CSSAnimation).animationName ?? (animation as CSSTransition).transitionProperty ?? animation.id;
      const target = (animation.effect as KeyframeEffect | null)?.target as HTMLElement | null;
      return `${name}@${target?.dataset.testid ?? target?.getAttribute("role") ?? target?.tagName ?? "?"}`;
    }));
}

/**
 * Every non-loop animation finishes within the budget and leaves nothing running. A motion can start a follow-on one
 * (a pressed button's hover ends when the dialog it opened covers it, and its plate eases back), so each round waits on
 * what is running then, within the budget, until a round finds nothing new.
 */
async function expectSettles(page: Page): Promise<void> {
  for (let round = 0; round < 3; round += 1) {
    await settleRound(page);
    if ((await running(page)).length === 0) break;
  }
  expect(await running(page)).toEqual([]);
}

async function settleRound(page: Page): Promise<void> {
  const late = await page.evaluate((budget) => {
    const pending = document.getAnimations()
      .filter((animation) => animation.playState === "running" && animation.effect?.getTiming().iterations !== Infinity);
    return Promise.race([
      Promise.all(pending.map((animation) => animation.finished.then(() => true, () => true))).then(() => [] as string[]),
      new Promise<string[]>((resolve) => setTimeout(() => resolve(pending.filter((animation) => animation.playState === "running").map((animation) => {
        const target = (animation.effect as KeyframeEffect | null)?.target as HTMLElement | null;
        const name = (animation as CSSAnimation).animationName ?? `transition:${(animation as CSSTransition).transitionProperty}`;
        return `${name}@${target?.dataset.testid ?? target?.className ?? "?"} ${animation.effect?.getTiming().duration}ms`;
      })), budget + 84)),
    ]);
  }, MOTION_BUDGET_MS);
  expect(late, "motion finishes within its budget").toEqual([]);
}

const rect = (locator: Locator) => locator.evaluate((element) => {
  const box = element.getBoundingClientRect();
  return [box.x, box.y, box.width, box.height].map((value) => Math.round(value * 2) / 2);
});

/**
 * Record every animation that starts during `action`, as `name@testid` (the dialog overlay has no test id and reads as
 * `name@overlay`). Listening in the page, rather than sampling afterwards, sees an exit even when it ends before a
 * round trip could look.
 */
async function startsDuring(page: Page, action: () => Promise<void>): Promise<string[]> {
  await page.evaluate(() => {
    const log: string[] = [];
    (window as unknown as { __motionStarts: string[] }).__motionStarts = log;
    document.addEventListener("animationstart", (event) => {
      const target = event.target as HTMLElement;
      const name = target.dataset.testid ?? (target.classList.contains("ave-dialog-overlay") ? "overlay" : target.tagName.toLowerCase());
      log.push(`${event.animationName}@${name}`);
    }, true);
  });
  await action();
  await expectSettles(page);
  return page.evaluate(() => (window as unknown as { __motionStarts: string[] }).__motionStarts);
}

/** Open and close each surface; returns the settled rects so a reduced-motion pass can compare them. */
async function exercise(page: Page, motion: boolean): Promise<Record<string, number[]>> {
  const rects: Record<string, number[]> = {};
  // With motion, each surface plays exactly its own enter and exit; under reduced motion the enters are gone and only the
  // 1ms exits that Radix and the presence hook wait on remain.
  const expectStarts = (starts: string[], withMotion: string[], reduced: string[]) => {
    const targets = new Set([...withMotion, ...reduced].map((start) => start.split("@")[1]));
    expect(starts.filter((start) => targets.has(start.split("@")[1])).sort()).toEqual((motion ? withMotion : reduced).sort());
  };

  // Popover: the notification centre.
  const center = page.getByTestId("notification-center");
  expectStarts(await startsDuring(page, async () => {
    await page.getByTestId("notification-bell").click();
    await center.waitFor();
  }), ["ave-float-in@notification-center"], []);
  rects.popover = await rect(center);
  expectStarts(await startsDuring(page, async () => {
    await page.keyboard.press("Escape");
    await expect(center).toHaveCount(0);
  }), ["ave-float-out@notification-center"], ["ave-float-out@notification-center"]);

  // Dialog: the work-board move dialog, overlay and content.
  await page.getByTestId("toolbar-work-board").click();
  const card = page.getByTestId("work-board-card").filter({ hasText: "Outline export checklist" });
  await card.waitFor();
  await expectSettles(page);
  const dialog = page.getByTestId("work-board-move-dialog");
  expectStarts(await startsDuring(page, async () => {
    await card.getByTestId("work-board-move").click();
    await dialog.waitFor();
  }), ["ave-enter-float@work-board-move-dialog", "ave-fade-in@overlay"], []);
  rects.dialog = await rect(dialog);
  expectStarts(await startsDuring(page, async () => {
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  }), ["ave-exit-float@work-board-move-dialog", "ave-fade-out@overlay"], ["ave-exit-float@work-board-move-dialog", "ave-fade-out@overlay"]);
  await page.getByTestId(`sidebar-session-${SESSION_ID}`).click();
  await expectSettles(page);

  // Dock: the conversation's side panel takes its width at once; its content slides on the spring and fades separately.
  const toggle = page.locator("[data-testid='pane-panel-toggle']:visible").first();
  const panel = page.getByTestId("chat-side-panel-motion");
  expectStarts(await startsDuring(page, async () => {
    await toggle.click();
    await expect(panel).toBeVisible();
  }), ["ave-enter-dock@chat-side-panel-motion", "ave-fade-in@chat-side-panel-motion"], []);
  rects.dock = await rect(panel);
  expectStarts(await startsDuring(page, async () => {
    await toggle.click();
    await expect(panel).toBeHidden();
  }), ["ave-exit-dock@chat-side-panel-motion"], []);

  // Press on the current button: no layout shift while held, and it settles.
  const bell = page.getByTestId("notification-bell");
  const before = await rect(bell);
  const box = await bell.boundingBox();
  if (!box) throw new Error("bell has no box");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  expect(await rect(bell)).toEqual(before);
  await page.mouse.move(0, 0);
  await page.mouse.up();
  await expectSettles(page);
  rects.press = await rect(bell);
  return rects;
}

test.describe("motion foundations", () => {
  test.skip(!builtMainExists(), "dist/src/main/main.js not built; run bun run build first");

  test("first paint and a reopened saved chat stay still", async () => {
    const page = await launch();
    // The transcript restored at launch carries no entry animation.
    await expect(page.getByText("message 49", { exact: true })).toBeVisible();
    expect(await page.locator(".ave-anim-message-in").count()).toBe(0);
    await expectSettles(page);
    // Switching away and back is a new population, not 50 arrivals.
    await page.getByTestId("sidebar-new-chat").click();
    await expect(page.getByText("message 49", { exact: true })).toHaveCount(0);
    await expectSettles(page);
    await page.evaluate(() => {
      (window as unknown as { __started: string[] }).__started = [];
      document.addEventListener("animationstart", (event) => (window as unknown as { __started: string[] }).__started.push(event.animationName), true);
    });
    await page.getByTestId(`sidebar-session-${SESSION_ID}`).click();
    await expect(page.getByText("message 49", { exact: true })).toBeVisible();
    await page.waitForTimeout(600);
    const started = await page.evaluate(() => (window as unknown as { __started: string[] }).__started);
    expect(started.filter((name) => name === "ave-enter-rise")).toEqual([]);
    expect(await page.locator(".ave-anim-message-in").count()).toBe(0);
    await expectSettles(page);
  });

  test("a leaving node never matches a test-id locator, from the page, a locator or a frame", async () => {
    const page = await launch();
    await page.evaluate(() => {
      const root = document.createElement("div");
      root.dataset.testid = "hygiene-root";
      root.innerHTML = '<div data-testid="hygiene-probe">live</div>'
        + '<div data-motion-exiting=""><div data-testid="hygiene-probe">leaving inside</div></div>'
        + '<div data-testid="hygiene-probe" data-motion-exiting="">leaving</div>';
      document.body.append(root);
    });
    await expect(page.getByTestId("hygiene-probe")).toHaveText("live");
    await expect(page.getByTestId("hygiene-root").getByTestId("hygiene-probe")).toHaveText("live");
    await expect(page.mainFrame().getByTestId("hygiene-probe")).toHaveCount(1);
    // A spec that means to look at the leaving node says so.
    await expect(anyByTestId(page, "hygiene-probe")).toHaveCount(3);
  });

  test("the rail's selection plate slides to the new view, lands on its button, and moves at once under reduced motion", async () => {
    const page = await launch();
    const rail = page.getByTestId("sidebar-rail");
    const plate = rail.locator(":scope > [data-selection-plate]");
    const views = page.getByTestId("sidebar-rail-views").locator("[data-plate-id]");
    expect(await views.count()).toBeGreaterThanOrEqual(2);
    const onButton = async (button: Locator) => {
      const [under, row] = await Promise.all([plate.boundingBox(), button.boundingBox()]);
      return !!under && !!row && [under.x - row.x, under.y - row.y, under.width - row.width, under.height - row.height]
        .every((delta) => Math.abs(delta) < 1);
    };
    const selectAndObserveSlide = async (button: Locator) => {
      // Record the move in its own frame. By the time the click round trip ends the slide may already have settled.
      const observation = await plate.evaluateHandle((element) => {
        let slid = false;
        const observer = new MutationObserver(() => {
          slid ||= element.getAnimations().some((animation) =>
            String(((animation.effect as KeyframeEffect).getKeyframes()[0] as Keyframe).transform ?? "").startsWith("translateY("));
        });
        observer.observe(element, { attributes: true, attributeFilter: ["style"] });
        return () => { observer.disconnect(); return slid; };
      });
      await button.click();
      await expect(button).toHaveAttribute("aria-current", "page");
      return observation.evaluate((finish) => finish());
    };
    await views.nth(0).click();
    await expect(views.nth(0)).toHaveAttribute("aria-current", "page");
    await expect.poll(() => onButton(views.nth(0))).toBe(true);
    await expectSettles(page);
    expect(await selectAndObserveSlide(views.nth(1))).toBe(true);
    await expectSettles(page);
    expect(await onButton(views.nth(1))).toBe(true);
    // A resized window moves the plate with its button, without a slide.
    if (!context) throw new Error("app not launched");
    await setWindowSize(context.app, 1243, 640);
    await expect.poll(() => onButton(views.nth(1))).toBe(true);
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect(await selectAndObserveSlide(views.nth(0))).toBe(false);
    expect(await onButton(views.nth(0))).toBe(true);
  });

  test("the session list moves a conversation to its new place and stays still under reduced motion", async () => {
    const page = await launch();
    const row = (id: string) => page.getByTestId(`sidebar-row-session-${id}`);
    await expect(row(OLDER_ID)).toBeVisible();
    await expectSettles(page);
    // Watch for the list's moves on the two rows from here on.
    await page.evaluate(() => {
      const w = window as unknown as { __moves: string[] };
      w.__moves = [];
      const watch = () => {
        for (const animation of document.getAnimations()) {
          const target = (animation.effect as KeyframeEffect | null)?.target as HTMLElement | null;
          const id = target?.dataset.flipId;
          if (id && animation.id === "ave-flip" && !w.__moves.includes(id)) w.__moves.push(id);
        }
        requestAnimationFrame(watch);
      };
      requestAnimationFrame(watch);
    });
    const order = () => page.locator('[data-testid="sidebar-tree"] [data-flip-id]:not([data-motion-exiting])')
      .evaluateAll((rows) => rows.map((element) => element.getAttribute("data-testid")));
    const before = await order();
    // Pinning the conversation lower in the list lifts it to the top.
    const lower = before.indexOf(`sidebar-row-session-${OLDER_ID}`) > before.indexOf(`sidebar-row-session-${SESSION_ID}`) ? OLDER_ID : SESSION_ID;
    await row(lower).hover();
    await page.getByTestId(`sidebar-session-pin-${lower}`).click();
    await expect.poll(async () => (await order())[0]).toBe(`sidebar-row-session-${lower}`);
    await expect.poll(() => page.evaluate(() => (window as unknown as { __moves: string[] }).__moves.length)).toBeGreaterThan(0);
    await expectSettles(page);
    // Reduced motion: unpinning puts it back at once.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.evaluate(() => { (window as unknown as { __moves: string[] }).__moves = []; });
    await row(lower).hover();
    await page.getByTestId(`sidebar-session-pin-${lower}`).click();
    await expect.poll(async () => (await order())[0]).not.toBe(`sidebar-row-session-${lower}`);
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => (window as unknown as { __moves: string[] }).__moves)).toEqual([]);
  });

  test("a tile opened beside rises in once while the tile restored at launch stays still", async () => {
    const page = await launch();
    const tiles = page.locator('[data-testid="pane"]');
    await expect(tiles).toHaveCount(1);
    await expect(tiles.first()).not.toHaveClass(/ave-anim-slide-up/);
    // With an expanded sidebar, leave the canvas above the split exit threshold even at fractional display scales.
    if (!context) throw new Error("app not launched");
    await setWindowSize(context.app, 1400, 768);
    await page.getByTestId("pane-split").first().click();
    await page.getByTestId("pane-split-row").click();
    await expect(tiles).toHaveCount(2);
    await expect(page.locator('[data-testid="pane"].ave-anim-slide-up')).toHaveCount(1);
    expect(await tiles.first().evaluate((element) => element.classList.contains("ave-anim-slide-up"))).toBe(false);
    await expectSettles(page);
  });

  test("a raised button sinks while held and springs back; the segmented thumb slides; the composer grows with its text", async () => {
    const page = await launch();
    const app = context?.app;
    if (!app) throw new Error("app not launched");
    const measure = async (motion: boolean) => {
      // Press: the held button takes the sink and moves half a pixel down; released, it settles back to the raise.
      await sendRendererEvent(app, page, "ave:view:activate", { viewKey: "settings", settingsTab: "appearance" });
      const track = page.locator("[role='radiogroup'][data-setting-id='appearance.mode']");
      await track.waitFor();
      await expectSettles(page);
      const button = page.locator("button.ave-press:not(.ave-press-ghost):visible").first();
      const look = () => button.evaluate((el) => ({ shadow: getComputedStyle(el).boxShadow, transform: getComputedStyle(el).transform }));
      const rest = await look();
      const box = await button.boundingBox();
      if (!box) throw new Error("no raised button");
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await expectSettles(page);
      const held = await look();
      expect(held.transform).toBe("matrix(1, 0, 0, 1, 0, 0.5)");
      expect(held.shadow).not.toBe(rest.shadow);
      await page.mouse.move(0, 0);
      await page.mouse.up();
      await expectSettles(page);
      expect(await look()).toEqual(rest);

      // Segmented: the thumb lands on the chosen option, after sliding there (or at once under reduced motion).
      const plate = track.locator("[data-selection-plate]");
      const from = await track.locator("[role='radio'][aria-checked='true']").getAttribute("data-value");
      const to = from === "light" ? "dark" : "light";
      const target = track.locator(`[role='radio'][data-value='${to}']`);
      await target.click();
      await expect(target).toHaveAttribute("aria-checked", "true");
      await expectSettles(page);
      const [[plateX = 0, , plateW = 0], [optionX = 0, , optionW = 0]] = [await rect(plate), await rect(target)];
      expect(Math.abs(plateX - optionX)).toBeLessThanOrEqual(1);
      expect(Math.abs(plateW - optionW)).toBeLessThanOrEqual(1);
      await track.locator(`[role='radio'][data-value='${from}']`).click();
      await expectSettles(page);

      // Composer grow: four lines raise the field and its well; the field's height eases at most once per change.
      await page.getByTestId(`sidebar-session-${SESSION_ID}`).click();
      const field = page.getByTestId("composer-textarea").first();
      await field.waitFor();
      await expectSettles(page);
      const frame = page.getByTestId("composer-frame").first();
      const [fieldBefore, frameBefore] = [await rect(field), await rect(frame)];
      const transitions = await field.evaluate((el) => getComputedStyle(el).transitionProperty);
      expect(transitions).toBe("height");
      await field.fill("one\ntwo\nthree\nfour");
      await expectSettles(page);
      const [fieldAfter, frameAfter] = [await rect(field), await rect(frame)];
      const height = (box: number[]) => box[3] ?? 0;
      expect(height(fieldAfter)).toBeGreaterThan(height(fieldBefore) + 30);
      expect(height(frameAfter) - height(frameBefore)).toBeCloseTo(height(fieldAfter) - height(fieldBefore), 0);
      await field.fill("");
      await expectSettles(page);
      expect(await rect(field)).toEqual(fieldBefore);
      return { motion, field: height(fieldAfter), frame: height(frameAfter) };
    };
    const moving = await measure(true);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const still = await measure(false);
    expect({ ...still, motion: true }).toEqual(moving);
  });

  test("popover, dialog, dock and press animate, finish in budget, and reduced motion keeps the layout", async () => {
    const page = await launch();
    const moving = await exercise(page, true);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const still = await exercise(page, false);
    expect(still).toEqual(moving);
  });
});
