/**
 * The work board's depth in the running app (docs/DESIGN.md, Depth), in github-light and github-dark at a real window size:
 * a. each column is the soft well, a step (>= 1.06:1) darker than the ground it sits on;
 * b. a card is the plane on that well, a step apart from it, with no border;
 * c. a done card is flat: the well shows through inside its hairline;
 * d. the card whose run waits on the user carries the signal halo, a blurred glow with no ring edge, and the column does not
 *    clip the glow at the card's edge;
 * e. while a card is held over another column, that column keeps its ground and only gains the drop ring, and the card in
 *    flight floats on e1 with no border.
 * The measured values go to the test's output as `board-depth.json`.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { applyScheme, buildLlmSettings, launchSeededElectron, setWindowSize, teardownSeededElectron, type SeededElectronContext } from "./seeded-electron.js";
import { sendRendererEvent } from "./renderer-events.js";

const SESSION_ID = "e4000000-dd33-4ee4-8ff5-aaaaaaaaaaaa";

let context: SeededElectronContext | undefined;
test.afterEach(async () => {
  if (context) await teardownSeededElectron(context, { terminate: true });
  context = undefined;
});

/** Reads the columns and cards in the page. */
function probe(page: Page) {
  return page.evaluate(() => {
    const parse = (value: string): [number, number, number, number] | null => {
      const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/.exec(value);
      return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])] : null;
    };
    const read = (value: string): [number, number, number, number] => {
      const colour = parse(value);
      if (!colour) throw new Error(`unreadable colour: ${value}`);
      return colour;
    };
    const luminance = ([r, g, b]: number[]) => {
      const lin = (c: number) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * lin(r ?? 0) + 0.7152 * lin(g ?? 0) + 0.0722 * lin(b ?? 0);
    };
    const contrast = (a: number[], b: number[]) => {
      const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
      return Math.round(((hi + 0.05) / (lo + 0.05)) * 1000) / 1000;
    };
    const mix = (top: number[], under: number[], alpha: number) => [0, 1, 2].map((i) => Math.round((top[i] ?? 0) * alpha + (under[i] ?? 0) * (1 - alpha)));
    const windowGround = (() => {
      const el = document.createElement("span");
      el.className = "bg-background";
      document.body.append(el);
      const colour = read(getComputedStyle(el).backgroundColor);
      el.remove();
      return colour.slice(0, 3);
    })();
    /** The colour painted behind an element's content: its translucent backgrounds over the first opaque one. */
    const ground = (el: Element | null): number[] => {
      const stack: [number, number, number, number][] = [];
      let base = windowGround;
      for (let at = el; at; at = at.parentElement) {
        const c = parse(getComputedStyle(at).backgroundColor);
        if (!c || c[3] === 0) continue;
        if (c[3] >= 0.99) { base = c.slice(0, 3); break; }
        stack.push(c);
      }
      return stack.reverse().reduce((under, top) => mix(top, under, top[3]), base);
    };
    const layers = (shadow: string) => {
      const out: string[] = [];
      let depth = 0, start = 0;
      for (let i = 0; i < shadow.length; i++) {
        if (shadow[i] === "(") depth++;
        else if (shadow[i] === ")") depth--;
        else if (shadow[i] === "," && depth === 0) { out.push(shadow.slice(start, i).trim()); start = i + 1; }
      }
      out.push(shadow.slice(start).trim());
      return out.filter((layer) => layer && layer !== "none" && !/^rgba\(0, 0, 0, 0\)(?: 0px){4}(?: inset)?$/.test(layer));
    };
    const hex = (c: number[]) => `#${c.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
    const borders = (el: Element) => {
      const cs = getComputedStyle(el);
      return ["top", "right", "bottom", "left"].map((side) => Number.parseFloat(cs.getPropertyValue(`border-${side}-width`))).reduce((a, b) => a + b, 0);
    };
    const panel = document.querySelector("[data-testid='pane']") ?? document.querySelector("[data-testid='work-board-panel']");
    const columns = Array.from(document.querySelectorAll<HTMLElement>("[data-testid^='work-board-column-']")).filter((el) => /^work-board-column-[a-z-]+$/.test(el.dataset.testid ?? "") && !/-count$|-list$/.test(el.dataset.testid ?? ""));
    const column = columns.map((el) => {
      const own = ground(el);
      const under = ground(el.parentElement);
      return {
        testId: el.dataset.testid,
        depth: el.getAttribute("data-depth"),
        role: el.getAttribute("data-depth-role"),
        background: hex(own),
        under: hex(under),
        stepFromUnder: contrast(own, under),
        darker: luminance(own) < luminance(under),
        borderWidth: borders(el),
        insetLayers: layers(getComputedStyle(el).boxShadow).filter((l) => /inset/.test(l)).length,
      };
    });
    const cards = Array.from(document.querySelectorAll<HTMLElement>("[data-testid='work-board-card']"));
    const card = (el: HTMLElement) => {
      const well = ground(el.closest("[data-depth='sink-soft']"));
      const own = ground(el);
      const shadow = layers(getComputedStyle(el).boxShadow);
      const halo = shadow.find((layer) => /0px 0px 18px 2px$/.test(layer)) ?? null;
      const hardRings = shadow.filter((layer) => {
        const lengths = layer.replace(/rgba?\([^)]*\)/, "").match(/-?[\d.]+px/g)?.map(Number.parseFloat) ?? [];
        return !/inset/.test(layer) && (lengths[2] ?? 0) === 0 && (lengths[3] ?? 0) > 1;
      });
      const box = el.getBoundingClientRect();
      // The nearest ancestor that clips: the column's scroll viewport.
      let clipper: Element | null = el.parentElement;
      while (clipper && getComputedStyle(clipper).overflowX === "visible" && getComputedStyle(clipper).overflowY === "visible") clipper = clipper.parentElement;
      const clip = clipper?.getBoundingClientRect();
      const wellBox = el.closest("[data-depth='sink-soft']")?.getBoundingClientRect();
      return {
        title: el.querySelector("button[type='button']:not([data-testid])")?.textContent?.trim() ?? "",
        signal: el.getAttribute("data-signal"),
        background: getComputedStyle(el).backgroundColor,
        painted: hex(own),
        well: hex(well),
        stepFromWell: contrast(own, well),
        borderWidth: borders(el),
        outline: getComputedStyle(el).outlineStyle === "none" ? "none" : `${getComputedStyle(el).outlineStyle} ${getComputedStyle(el).outlineWidth} ${getComputedStyle(el).outlineColor}`,
        shadowLayers: shadow,
        halo,
        hardRings,
        // Room the column leaves around the card for the glow, on each side (the scroll area's gutter).
        gutter: clip ? { left: Math.round(box.left - clip.left), right: Math.round(clip.right - box.right), top: Math.round(box.top - clip.top) } : null,
        // What is left of the halo where the clip cuts it, on each side, as a step on the well: a glow `0 0 <blur> <spread>`
        // covers 1 - Φ((d - spread) / (blur / 2)) of its alpha at a distance d from the card. `insideWell` is how far inside
        // the well's own edge the cut falls (0: the glow ends where the well does).
        haloAtClip: (() => {
          const geometry = halo ? /(-?[\d.]+)px (-?[\d.]+)px ([\d.]+)px ([\d.]+)px$/.exec(halo) : null;
          const colour = halo ? parse(halo) : null;
          if (!geometry || !colour || !clip || !wellBox) return null;
          const normalCdf = (x: number) => {
            const z = Math.abs(x) / Math.SQRT2;
            const t = 1 / (1 + 0.3275911 * z);
            const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
            return 0.5 * (1 + (x < 0 ? -erf : erf));
          };
          const [blur, spread] = [Number(geometry[3]), Number(geometry[4])];
          const side = (d: number, insideWell: number) => {
            const alpha = colour[3] * (1 - normalCdf((d - spread) / (blur / 2)));
            return { distance: Math.round(d), insideWell: Math.round(insideWell), step: contrast(mix(colour, well, alpha), well) };
          };
          return {
            atEdge: contrast(mix(colour, well, colour[3] * normalCdf(spread / (blur / 2))), well),
            left: side(box.left - clip.left, clip.left - wellBox.left),
            right: side(clip.right - box.right, wellBox.right - clip.right),
            top: side(box.top - clip.top, clip.top - wellBox.top),
          };
        })(),
        hairline: (() => {
          const layer = shadow.find((l) => /^rgba?\([^)]*\) 0px 0px 0px 1px inset$/.test(l));
          const c = layer ? parse(layer) : null;
          return c ? { layer, step: contrast(mix(c, well, c[3]), well) } : null;
        })(),
      };
    };
    return {
      scheme: document.documentElement.getAttribute("data-scheme"),
      panel: panel ? hex(ground(panel)) : null,
      columns: column,
      cards: cards.map(card),
    };
  });
}

test("board columns are wells, cards plates on them, a done card flat and a waiting card haloed", async () => {
  const testInfo = test.info();
  const now = Date.now();
  const at = new Date(now).toISOString();
  const past = new Date(now - 3 * 86_400_000).toISOString();
  context = await launchSeededElectron({
    settings: buildLlmSettings(),
    sessionId: SESSION_ID,
    historyRows: [
      { index: 0, role: "user", content: "Plan the export work", createdAt: now - 4000 },
      { index: 1, role: "assistant", content: "The board has it.", createdAt: now - 3000 },
    ],
    prepareHome: (home) => {
      mkdirSync(join(home, "work-board"), { recursive: true });
      writeFileSync(join(home, "work-board", "board.json"), JSON.stringify({ version: 1, nextId: 5, items: [
        { id: 1, title: "Outline export checklist", status: "planned", priority: "medium", created_at: at, updated_at: at },
        { id: 2, title: "Archive last release", status: "completed", priority: "low", created_at: at, updated_at: at },
        { id: 3, title: "Check the import mapping", status: "in_progress", priority: "high", created_at: at, updated_at: at },
        { id: 4, title: "Renew the signing key", status: "planned", priority: "high", due_at: past, created_at: at, updated_at: at },
      ] }));
    },
  });
  const { app, page } = context;
  await setWindowSize(app, 1280, 800);
  await page.getByTestId("composer-textarea").first().waitFor({ timeout: 60_000 });
  await page.getByTestId("toolbar-work-board").click();
  await expect(page.getByTestId("work-board-card")).toHaveCount(4);
  // The in-progress item's run asks the user for its plan.
  await sendRendererEvent(app, page, "ave:work-board:run-progress", { itemId: 3, phase: "awaiting_approval", at: new Date().toISOString() });
  const waiting = page.getByTestId("work-board-card").filter({ hasText: "Check the import mapping" });
  await expect(waiting).toHaveAttribute("data-signal", "approval");

  const measured: unknown[] = [];
  for (const [mode, scheme] of [["light", "github-light"], ["dark", "github-dark"]] as const) {
    await applyScheme(page, mode, scheme);
    const board = await probe(page);
    measured.push({ board });
    writeFileSync(testInfo.outputPath("board-depth.json"), JSON.stringify(measured, null, 2));

    // a. Wells, a step darker than what they sit on, no border.
    expect(board.columns.length, scheme).toBe(4);
    for (const column of board.columns) {
      expect([column.depth, column.role], `${scheme} ${column.testId}`).toEqual(["sink-soft", "lane"]);
      expect(column.darker, `${scheme} ${column.testId} darker than ${column.under}`).toBe(true);
      expect(column.stepFromUnder, `${scheme} ${column.testId} step`).toBeGreaterThanOrEqual(1.06);
      expect(column.borderWidth, `${scheme} ${column.testId} border`).toBe(0);
      expect(column.insetLayers, `${scheme} ${column.testId} inset`).toBeGreaterThan(0);
    }
    const byTitle = (title: string) => {
      const found = board.cards.find((card) => card.title === title);
      if (!found) throw new Error(`${scheme}: no card ${title}`);
      return found;
    };
    // b. Plates on the well.
    for (const title of ["Outline export checklist", "Renew the signing key", "Check the import mapping"]) {
      const card = byTitle(title);
      expect(card.borderWidth, `${scheme} ${title} border`).toBe(0);
      expect(card.stepFromWell, `${scheme} ${title} apart from its column`).toBeGreaterThanOrEqual(1.06);
      expect(card.hardRings, `${scheme} ${title} hard ring`).toEqual([]);
    }
    expect(byTitle("Renew the signing key").outline, `${scheme} overdue edge`).toMatch(/^solid 1px/);
    // c. Done: flat, the well through, a hairline.
    const done = byTitle("Archive last release");
    expect(done.background, `${scheme} done ground`).toBe("rgba(0, 0, 0, 0)");
    expect(done.hairline?.step ?? 0, `${scheme} done hairline`).toBeGreaterThanOrEqual(1.06);
    // d. The waiting card: the halo, a glow, with room for it inside the column.
    const needs = byTitle("Check the import mapping");
    expect(needs.signal, scheme).toBe("approval");
    expect(needs.halo, `${scheme} halo`).not.toBeNull();
    expect(byTitle("Outline export checklist").halo, `${scheme} no halo on an idle card`).toBeNull();
    // The halo shows a step where it meets the card. Where the column's viewport cuts it, the cut is the well's own edge, or
    // the glow has faded there (under 1.03:1, the pane glow's floor at its clip).
    expect(needs.haloAtClip?.atEdge ?? 0, `${scheme} halo at the card's edge`).toBeGreaterThanOrEqual(1.06);
    for (const side of ["left", "right", "top"] as const) {
      const cut = needs.haloAtClip?.[side];
      if (!cut) throw new Error(`${scheme}: no halo measure`);
      if (cut.insideWell > 1) expect(cut.step, `${scheme} halo cut ${cut.insideWell}px inside the well on the ${side}`).toBeLessThan(1.03);
    }
  }

  // e. Held over another column: the column keeps its ground; the drop ring and the e1 card in flight are all that change.
  const source = page.getByTestId("work-board-card").filter({ hasText: "Outline export checklist" }).getByTestId("work-board-drag-handle");
  const target = page.getByTestId("work-board-column-in-progress");
  const before = await target.evaluate((el) => getComputedStyle(el).backgroundColor);
  const from = await source.boundingBox();
  const to = await target.boundingBox();
  if (!from || !to) throw new Error("board drag geometry is unavailable");
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 10, from.y + from.height / 2, { steps: 3 });
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 });
  await expect(target).toHaveAttribute("data-drop-target", "true");
  const over = await target.evaluate((el) => ({ background: getComputedStyle(el).backgroundColor, shadow: getComputedStyle(el).boxShadow }));
  const overlay = await page.getByTestId("work-board-drag-overlay").evaluate((el) => {
    const cs = getComputedStyle(el);
    return { shadow: cs.boxShadow, border: cs.borderTopWidth, e1: getComputedStyle(document.documentElement).getPropertyValue("--shadow-e1").trim() };
  });
  await page.mouse.up();
  await page.keyboard.press("Escape");
  measured.push({ drag: { before, over, overlay } });
  writeFileSync(testInfo.outputPath("board-depth.json"), JSON.stringify(measured, null, 2));
  expect(over.background, "column ground while held over").toBe(before);
  expect(over.shadow, "drop ring").toMatch(/0px 0px 0px 2px/);
  expect(overlay.border, "card in flight border").toBe("0px");
  expect(overlay.shadow, "card in flight shadow").not.toBe("none");
  await testInfo.attach("board-depth", { path: testInfo.outputPath("board-depth.json"), contentType: "application/json" });
});
