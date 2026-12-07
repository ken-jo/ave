/**
 * Runtime depth census (docs/DESIGN.md, Depth), in the running app at a real window size, in github-light and
 * github-dark, on the chat, the board and the appearance settings:
 * a. every element whose computed shadow has a blurred inset layer is a marked recess (`data-depth` sink or sink-soft)
 *    with a concave role;
 * b. no recess sits inside a recess;
 * c. keycaps and status chips are flat: no shadow, or only the keycap's 1px lip;
 * d. a focused raised button keeps its raise and shows the 2px foreground outline;
 * e. the session pane is not a recess.
 * And, in github-dark, the exaggerated-edge sweep: the user bubble, a popup menu, a status chip and the chosen scheme
 * card draw no edge that reads as a full-foreground line.
 * And, in every scheme on an opaque window, a button held on the title band sinks a visible step off the canvas.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  buildLlmSettings, builtMainExists, launchSeededElectron, setWindowSize, teardownSeededElectron,
  type SeededElectronContext,
} from "./seeded-electron.js";
import { sendRendererEvent } from "./renderer-events.js";
import { DARK_SCHEME_IDS, LIGHT_SCHEME_IDS } from "../../../src/shared/appearance-settings.js";

const SESSION_ID = "e2000000-bb11-4cc2-8dd3-eeeeeeeeeeee";
const CONCAVE_ROLES = ["input", "composer", "track", "lane", "pending", "pressed"];

let context: SeededElectronContext | undefined;
test.afterEach(async () => {
  if (context) await teardownSeededElectron(context, { terminate: true });
  context = undefined;
});

async function launch(): Promise<SeededElectronContext> {
  const now = Date.now();
  context = await launchSeededElectron({
    settings: buildLlmSettings(),
    sessionId: SESSION_ID,
    historyRows: [
      { index: 0, role: "user", content: "Please check the `build` step", createdAt: now - 4000 },
      { index: 1, role: "assistant", content: "The build step passes.", createdAt: now - 3000 },
    ],
    prepareHome: (home) => {
      // A paused goal on the seeded session (paused, so it never starts a revival turn), so its status chip shows above the composer.
      const meta = join(home, "sessions", `${SESSION_ID}.meta.json`);
      const goalAt = new Date(now).toISOString();
      writeFileSync(meta, JSON.stringify({ ...JSON.parse(readFileSync(meta, "utf8")),
        goal: { text: "Keep the build green", status: "paused", round: 0, ceiling: 3, createdAt: goalAt, updatedAt: goalAt } }));
      mkdirSync(join(home, "work-board"), { recursive: true });
      const at = new Date().toISOString();
      writeFileSync(join(home, "work-board", "board.json"), JSON.stringify({ version: 1, nextId: 2, items: [
        { id: 1, title: "Outline export checklist", status: "planned", priority: "medium", created_at: at, updated_at: at },
      ] }));
    },
  });
  await setWindowSize(context.app, 1280, 800);
  await context.page.getByTestId("composer-textarea").first().waitFor({ timeout: 60_000 });
  return context;
}

async function applyScheme(page: Page, mode: "light" | "dark", scheme: string): Promise<void> {
  await page.evaluate(({ mode, scheme }) => (window as unknown as { aveApi: { updateSettings(patch: unknown): Promise<unknown> } })
    .aveApi.updateSettings({ appearance: { mode, [mode === "dark" ? "darkScheme" : "lightScheme"]: scheme } }), { mode, scheme });
  await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute("data-scheme"))).toBe(scheme);
}

/** Runs the census in the page; returns the offenders of a, b, c and e. */
function census(page: Page) {
  return page.evaluate((concave) => {
    /** Split a computed box-shadow into layers (commas inside colour functions do not split). */
    const layers = (shadow: string) => {
      const out: string[] = [];
      let depth = 0, start = 0;
      for (let i = 0; i < shadow.length; i++) {
        if (shadow[i] === "(") depth++;
        else if (shadow[i] === ")") depth--;
        else if (shadow[i] === "," && depth === 0) { out.push(shadow.slice(start, i).trim()); start = i + 1; }
      }
      out.push(shadow.slice(start).trim());
      // Tailwind composes unused ring and shadow slots as transparent zero layers; they draw nothing.
      return out.filter((layer) => layer && layer !== "none" && !/^rgba\(0, 0, 0, 0\)(?: 0px){4}$/.test(layer));
    };
    const lengths = (layer: string) => layer.replace(/(?:rgba?|hsla?|color|oklch|oklab)\([^)]*\)/g, "").match(/-?[\d.]+px/g)?.map(parseFloat) ?? [];
    const visible = (el: Element) => { const box = el.getBoundingClientRect(); return box.width > 0 && box.height > 0; };
    const name = (el: Element) => (el as HTMLElement).dataset.testid ?? `${el.tagName.toLowerCase()}.${String((el as HTMLElement).className).split(/\s+/).slice(0, 4).join(".")}`;
    const a: string[] = [], b: string[] = [], c: string[] = [];
    for (const el of Array.from(document.querySelectorAll("body *"))) {
      if (!visible(el)) continue;
      const blurredInset = layers(getComputedStyle(el).boxShadow).some((layer) => /\binset\b/.test(layer) && (lengths(layer)[2] ?? 0) > 0);
      if (!blurredInset) continue;
      const depth = el.getAttribute("data-depth");
      const role = el.getAttribute("data-depth-role") ?? "";
      if (!(depth === "sink" || depth === "sink-soft") || !concave.includes(role)) a.push(`${name(el)} depth=${depth} role=${role}`);
    }
    for (const el of Array.from(document.querySelectorAll("[data-depth^='sink']"))) {
      if (visible(el) && el.parentElement?.closest("[data-depth^='sink']")) b.push(name(el));
    }
    const lip = /^(?:rgba?|hsla?|color)\([^)]*\) 0px 1px 0px 0px$/;
    for (const el of Array.from(document.querySelectorAll("kbd, [data-testid='status-bar'] .rounded-full, [data-testid='session-goal-panel'], [data-testid='permission-mode-badge']"))) {
      if (!visible(el)) continue;
      const shadow = layers(getComputedStyle(el).boxShadow);
      if (shadow.length > 1 || (shadow.length === 1 && !lip.test(shadow[0] ?? ""))) c.push(`${name(el)} ${shadow.join(" | ")}`);
    }
    const pane = document.querySelector("[data-testid='pane']");
    const e = pane?.getAttribute("data-depth")?.startsWith("sink") ? ["pane is a recess"] : [];
    return { a, b, c, e };
  }, CONCAVE_ROLES);
}

/** Every drawn edge of an element (its borders and 1px spread rings) that reads within 1.5:1 of the foreground. */
function foregroundEdges(page: Page, selector: string) {
  return page.locator(selector).first().evaluate((el) => {
    const probe = document.createElement("canvas").getContext("2d");
    if (!probe) throw new Error("no 2d canvas");
    const rgba = (color: string): [number, number, number, number] => {
      probe.fillStyle = "#000"; probe.fillStyle = color;
      const value = probe.fillStyle;
      if (value.startsWith("#")) return [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16)).concat(1) as [number, number, number, number];
      const [r = 0, g = 0, b = 0, a = 1] = (value.match(/[\d.]+/g) ?? []).map(Number);
      return [r, g, b, a];
    };
    const channel = (v: number) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
    const lum = ([r = 0, g = 0, b = 0]: number[]) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    const ratio = (x: number[], y: number[]) => (Math.max(lum(x), lum(y)) + 0.05) / (Math.min(lum(x), lum(y)) + 0.05);
    const over = (top: number[], ground: number[]) => {
      const alpha = top[3] ?? 1;
      return [0, 1, 2].map((i) => (top[i] ?? 0) * alpha + (ground[i] ?? 0) * (1 - alpha));
    };
    const groundOf = (node: Element | null): number[] => {
      for (let cur = node; cur; cur = cur.parentElement) {
        const bg = rgba(getComputedStyle(cur).backgroundColor);
        if (bg[3] > 0.5) return bg;
      }
      return rgba(getComputedStyle(document.documentElement).backgroundColor);
    };
    const cs = getComputedStyle(el);
    const ground = over(rgba(cs.backgroundColor), groundOf(el.parentElement));
    const fg = rgba(`hsl(${getComputedStyle(document.documentElement).getPropertyValue("--foreground").trim().split(" ").join(", ")})`);
    const found: string[] = [];
    for (const side of ["Top", "Right", "Bottom", "Left"] as const) {
      if (parseFloat(cs.getPropertyValue(`border-${side.toLowerCase()}-width`)) < 1) continue;
      const edge = over(rgba(cs.getPropertyValue(`border-${side.toLowerCase()}-color`)), ground);
      if (ratio(edge, fg) < 1.5) found.push(`border-${side} ${ratio(edge, fg).toFixed(2)}`);
    }
    for (const layer of cs.boxShadow.split(/,(?![^(]*\))/)) {
      const color = /(?:rgba?|hsla?|color)\([^)]*\)/.exec(layer)?.[0];
      const lengths = layer.replace(color ?? "", "").match(/-?[\d.]+px/g)?.map(parseFloat) ?? [];
      if (!color || lengths.length < 4 || lengths[2] !== 0 || (lengths[3] ?? 0) < 1) continue;
      const edge = over(rgba(color), ground);
      if (ratio(edge, fg) < 1.5) found.push(`ring ${layer.trim()} ${ratio(edge, fg).toFixed(2)}`);
    }
    return found;
  });
}

test.describe("depth roles at runtime", () => {
  test.skip(!builtMainExists(), "dist/src/main/main.js not built; run bun run build first");

  test("recesses are marked, never nested; keycaps and chips are flat; focus keeps the raise; the pane is not a recess", async () => {
    const { app, page } = await launch();
    for (const [mode, scheme] of [["light", "github-light"], ["dark", "github-dark"]] as const) {
      await applyScheme(page, mode, scheme);
      await page.getByTestId("composer-textarea").first().waitFor();
      // (c) must have something to check: the seeded goal chip is on the chat.
      await page.getByTestId("session-goal-panel").waitFor();
      expect(await census(page), `${scheme} chat`).toEqual({ a: [], b: [], c: [], e: [] });

      await page.getByTestId("toolbar-work-board").click();
      await page.getByTestId("work-board-card").first().waitFor();
      expect(await census(page), `${scheme} board`).toEqual({ a: [], b: [], c: [], e: [] });

      await sendRendererEvent(app, page, "ave:view:activate", { viewKey: "settings", settingsTab: "appearance" });
      await page.locator("[data-setting-id='appearance.mode']").waitFor();
      expect(await census(page), `${scheme} settings`).toEqual({ a: [], b: [], c: [], e: [] });

      // d. A raised button, focused from the keyboard: the raise stays and the 2px foreground outline is drawn.
      const button = page.locator("button[data-depth='raise'][data-depth-role='control']:visible").first();
      await page.keyboard.press("Tab");
      await button.focus();
      const focus = await button.evaluate((el) => {
        const cs = getComputedStyle(el);
        const probe = document.createElement("span");
        probe.style.color = `hsl(${getComputedStyle(document.documentElement).getPropertyValue("--foreground").trim().split(" ").join(", ")})`;
        document.body.appendChild(probe);
        const foreground = getComputedStyle(probe).color;
        probe.remove();
        return { visible: el.matches(":focus-visible"), style: cs.outlineStyle, width: cs.outlineWidth, color: cs.outlineColor, foreground, shadow: cs.boxShadow };
      });
      expect(focus.visible, scheme).toBe(true);
      expect([focus.style, focus.width, focus.color], scheme).toEqual(["solid", "2px", focus.foreground]);
      expect(focus.shadow, scheme).not.toBe("none");
      await sendRendererEvent(app, page, "ave:view:activate", { viewKey: "home" });
      await page.getByTestId("composer-textarea").first().waitFor();
    }
  });

  test("the composer's focus outline is drawn whole, inside every clipping ancestor", async () => {
    const { app, page } = await launch();
    const field = page.getByTestId("composer-textarea").first();
    // At its tallest, in a short window, the well fills the dock column, so its top edge meets the column's clip.
    await setWindowSize(app, 900, 600);
    await field.click();
    await field.fill(Array.from({ length: 30 }, (_, line) => `line ${line + 1}`).join("\n"));
    await expect.poll(() => field.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    const clipped = await page.getByTestId("composer-frame").first().evaluate((frame) => {
      const cs = getComputedStyle(frame);
      if (cs.outlineStyle === "none") return ["no focus outline"];
      const reach = Number.parseFloat(cs.outlineWidth) + Number.parseFloat(cs.outlineOffset);
      const box = frame.getBoundingClientRect();
      const outline = { top: box.top - reach, left: box.left - reach, right: box.right + reach, bottom: box.bottom + reach };
      const found: string[] = [];
      for (let p = frame.parentElement; p; p = p.parentElement) {
        const style = getComputedStyle(p);
        if (style.overflowX === "visible" && style.overflowY === "visible") continue;
        const clip = p.getBoundingClientRect();
        const name = p.getAttribute("data-testid") ?? p.className.toString().slice(0, 60);
        if (outline.top < clip.top - 0.5) found.push(`${name} top ${(clip.top - outline.top).toFixed(1)}px`);
        if (outline.left < clip.left - 0.5) found.push(`${name} left ${(clip.left - outline.left).toFixed(1)}px`);
        if (outline.right > clip.right + 0.5) found.push(`${name} right ${(outline.right - clip.right).toFixed(1)}px`);
        if (outline.bottom > clip.bottom + 0.5) found.push(`${name} bottom ${(outline.bottom - clip.bottom).toFixed(1)}px`);
      }
      return found;
    });
    expect(clipped).toEqual([]);
  });

  test("a button held on the title band is a visible step off the canvas in every scheme", async () => {
    const { page } = await launch();
    const bell = page.getByTestId("notification-bell");
    const held: string[] = [];
    for (const [mode, ids] of [["light", LIGHT_SCHEME_IDS], ["dark", DARK_SCHEME_IDS]] as const) {
      for (const scheme of ids) {
        await applyScheme(page, mode, scheme);
        // The opaque window: on glass the band shows the window material, not the canvas.
        await page.evaluate(() => document.documentElement.removeAttribute("data-glass"));
        const box = await bell.boundingBox();
        if (!box) throw new Error("bell has no box");
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        // Read the held plate once its ground has finished sinking.
        await expect.poll(() => bell.evaluate((el) => getComputedStyle(el).transform)).not.toBe("none");
        await page.waitForTimeout(250);
        const ratio = await bell.evaluate((el) => {
          const paint = document.createElement("canvas").getContext("2d");
          if (!paint) throw new Error("no 2d context");
          const rgb = (c: string) => {
            paint.fillStyle = "#000";
            paint.fillStyle = c;
            const v = String(paint.fillStyle);
            return v.startsWith("#") ? [1, 3, 5].map((k) => Number.parseInt(v.slice(k, k + 2), 16)) : (v.match(/[\d.]+/g) ?? []).map(Number).slice(0, 3);
          };
          const channel = (v: number) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
          const lum = ([r = 0, g = 0, b = 0]: number[]) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
          let ground: number[] | undefined;
          for (let p = el.parentElement; p && !ground; p = p.parentElement) {
            const bg = getComputedStyle(p).backgroundColor;
            if (!/^rgba\(0, 0, 0, 0\)$|^transparent$/.test(bg)) ground = rgb(bg);
          }
          if (!ground) throw new Error("no opaque ground behind the bell");
          const plate = rgb(getComputedStyle(el).getPropertyValue("--plate-bottom").trim());
          const [a, b] = [lum(plate), lum(ground)];
          return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        });
        await page.mouse.move(0, 0);
        await page.mouse.up();
        if (ratio < 1.06) held.push(`${scheme} ${ratio.toFixed(3)}`);
      }
    }
    expect(held, "held title-band button closer than a visible step to the canvas").toEqual([]);
  });

  test("in github-dark the bubble, a popup, a status chip and the chosen scheme card draw no full-foreground edge", async () => {
    const { app, page } = await launch();
    await applyScheme(page, "dark", "github-dark");
    const bubble = page.getByTestId("user-message-bubble").first();
    await bubble.waitFor();
    expect(await foregroundEdges(page, "[data-testid='user-message-bubble']"), "bubble").toEqual([]);

    const composer = page.getByTestId("composer-textarea").first();
    await composer.click();
    await composer.fill("/");
    await page.getByTestId("inline-slash-menu").waitFor();
    expect(await foregroundEdges(page, "[data-testid='inline-slash-menu']"), "slash menu").toEqual([]);
    await composer.fill("");

    // A status chip: the session goal chip above the composer (seeded with a paused goal).
    await page.getByTestId("session-goal-panel").waitFor();
    expect(await foregroundEdges(page, "[data-testid='session-goal-panel']"), "goal chip").toEqual([]);

    await sendRendererEvent(app, page, "ave:view:activate", { viewKey: "settings", settingsTab: "appearance" });
    const card = page.locator("[data-scheme-id='github-dark']");
    await card.waitFor();
    expect(await card.getAttribute("aria-checked")).toBe("true");
    expect(await foregroundEdges(page, "[data-scheme-id='github-dark']"), "chosen scheme card").toEqual([]);
  });
});
