/**
 * The press plate never hides a state colour (docs/DESIGN.md, Depth), in every scheme, on the real components:
 * a ghost button that names its own hover background keeps it, at hover and while held (the window close button's red,
 * a calendar's selected day), and its label stays readable on it; a danger or caution action and an invalid field draw
 * a 1px edge in the state colour that stands 3:1 off what is under it; an unchecked checkbox or radio draws a 3:1 edge
 * (WCAG 1.4.11).
 */
import { expect, test, type Page } from "@playwright/test";
import { build } from "esbuild";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DARK_SCHEME_IDS, LIGHT_SCHEME_IDS } from "../../../src/shared/appearance-settings.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const STYLES = resolve(REPO_ROOT, "dist/src/styles.css");
let fixture: string;

test.use({ viewport: { width: 900, height: 640 } });
test.skip(!existsSync(STYLES), "Renderer styles are required; run bun run build:styles.");

test.beforeAll(async () => {
  const bundle = await build({
    stdin: {
      resolveDir: REPO_ROOT,
      loader: "tsx",
      contents: `
        import React from "react";
        import { createRoot } from "react-dom/client";
        import { CustomTitleBar } from "./src/ui/renderer/components/CustomTitleBar.tsx";
        import { Calendar } from "./src/components/ui/calendar.tsx";
        import { Button } from "./src/components/ui/button.tsx";
        import { Input } from "./src/components/ui/input.tsx";
        import { Textarea } from "./src/components/ui/textarea.tsx";
        import { Checkbox } from "./src/components/ui/checkbox.tsx";
        import { RadioGroup, RadioGroupItem } from "./src/components/ui/radio-group.tsx";
        import { applyAppearance } from "./src/ui/renderer/theme/resolve-theme.ts";
        import { DEFAULT_APPEARANCE } from "./src/shared/appearance-settings.ts";
        import { loadLocaleMessages } from "./src/i18n/messages/index.ts";
        import { setLocale } from "./src/i18n/runtime.ts";
        // A Windows-style window: the title band draws its own minimize, maximize and close buttons.
        window.avePlatform = { platform: "win32", isDarwin: false, windowControls: "trailing" };
        const noop = () => () => {};
        window.aveWindow = { minimize: async () => {}, toggleMaximize: async () => {}, close: async () => {}, onMaximizedChanged: noop, onFullscreenChanged: noop };
        window.showSurface = async () => {
          await loadLocaleMessages("en"); setLocale("en");
          createRoot(document.getElementById("root")).render(<div>
            <CustomTitleBar />
            <div className="p-6 bg-popover inline-block">
              <Calendar mode="single" selected={new Date(2026, 0, 14)} defaultMonth={new Date(2026, 0, 1)} />
            </div>
            <div className="flex gap-3 bg-popover p-6">
              <Button variant="danger" data-edge="danger">Deny</Button>
              <Button variant="caution" data-edge="caution">Stop</Button>
              <Input aria-label="name" aria-invalid data-edge="invalid-input" />
              <Textarea aria-label="note" aria-invalid data-edge="invalid-textarea" />
            </div>
            <div className="flex gap-3 bg-popover p-6">
              <Checkbox aria-label="off" data-edge="unchecked-checkbox" />
              <RadioGroup aria-label="pick" defaultValue="b"><RadioGroupItem value="a" aria-label="a" data-edge="unchecked-radio" /><RadioGroupItem value="b" aria-label="b" /></RadioGroup>
            </div>
          </div>);
        };
        window.applyScheme = (mode, scheme) => applyAppearance({ ...DEFAULT_APPEARANCE, mode, [mode === "dark" ? "darkScheme" : "lightScheme"]: scheme }, document, mode === "dark");
      `,
    },
    bundle: true,
    write: false,
    platform: "browser",
    format: "iife",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  fixture = bundle.outputFiles[0]?.text ?? "";
});

/** The label against the plate as painted over the button's own background, at both ends of the plate's gradient. */
async function hoveredContrast(page: Page, selector: string) {
  const target = page.locator(selector).first();
  await target.hover();
  // Reduced motion collapses the plate's transition; wait until the painted ground holds still anyway.
  const painted = () => target.evaluate((el) => {
    const cs = getComputedStyle(el);
    return [cs.backgroundColor, cs.getPropertyValue("--plate-top"), cs.getPropertyValue("--plate-bottom")].join("|");
  });
  let last = "";
  await expect.poll(async () => { const now = await painted(); const still = now === last; last = now; return still; }, { intervals: [100] }).toBe(true);
  return target.evaluate((el) => {
    const parse = (c: string) => {
      const m = c.match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/);
      if (!m) throw new Error(`unparsed colour ${c}`);
      return { rgb: [Number(m[1]), Number(m[2]), Number(m[3])], a: m[4] === undefined ? 1 : Number(m[4]) };
    };
    let ground = [255, 255, 255];
    const chain: Element[] = [];
    for (let p: Element | null = el; p; p = p.parentElement) chain.unshift(p);
    for (const node of chain) {
      const { rgb, a } = parse(getComputedStyle(node).backgroundColor);
      ground = ground.map((v, i) => (rgb[i] ?? 0) * a + v * (1 - a));
    }
    const cs = getComputedStyle(el);
    const over = (c: string) => { const { rgb, a } = parse(c); return ground.map((v, i) => (rgb[i] ?? 0) * a + v * (1 - a)); };
    const channel = (v: number) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
    const lum = ([r = 0, g = 0, b = 0]: number[]) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    const ratio = (x: number[], y: number[]) => (Math.max(lum(x), lum(y)) + 0.05) / (Math.min(lum(x), lum(y)) + 0.05);
    const text = over(cs.color);
    const top = over(cs.getPropertyValue("--plate-top").trim() || "rgba(0, 0, 0, 0)");
    const bottom = over(cs.getPropertyValue("--plate-bottom").trim() || "rgba(0, 0, 0, 0)");
    return { background: cs.backgroundColor, top: ratio(text, top), bottom: ratio(text, bottom) };
  });
}

test.describe("the press plate keeps a caller's state colour", () => {
  test.beforeEach(async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setContent(`<style>${readFileSync(STYLES, "utf8")}</style><div id="root"></div>`);
    await page.addScriptTag({ content: fixture });
    await page.evaluate(() => (window as unknown as { showSurface: () => Promise<void> }).showSurface());
    await page.getByTestId("titlebar-close").waitFor();
  });

  test("the close button's red and a selected day's fill show on hover, with a readable label, in every scheme", async ({ page }) => {
    const failures: string[] = [];
    for (const [mode, ids] of [["light", LIGHT_SCHEME_IDS], ["dark", DARK_SCHEME_IDS]] as const) {
      for (const scheme of ids) {
        await page.evaluate(([m, s]) => (window as unknown as { applyScheme: (m: string, s: string) => void }).applyScheme(m, s), [mode, scheme]);
        const destructive = await page.evaluate(() => {
          const probe = document.createElement("span");
          probe.className = "bg-destructive";
          document.body.append(probe);
          const colour = getComputedStyle(probe).backgroundColor;
          probe.remove();
          return colour;
        });
        const close = await hoveredContrast(page, "[data-testid='titlebar-close']");
        if (close.background !== destructive) failures.push(`${scheme} close background ${close.background}, not ${destructive}`);
        if (Math.min(close.top, close.bottom) < 4.5) failures.push(`${scheme} close label ${Math.min(close.top, close.bottom).toFixed(2)}`);
        const day = await hoveredContrast(page, "[data-selected='true'] button");
        if (Math.min(day.top, day.bottom) < 4.5) failures.push(`${scheme} selected day label ${Math.min(day.top, day.bottom).toFixed(2)}`);
        await page.mouse.move(0, 600);
      }
    }
    expect(failures).toEqual([]);
  });

  test("a danger or caution action, an invalid field and an unchecked box or radio draw a 1px edge, 3:1 off what is under it, in every scheme", async ({ page }) => {
    const failures: string[] = [];
    for (const [mode, ids] of [["light", LIGHT_SCHEME_IDS], ["dark", DARK_SCHEME_IDS]] as const) {
      for (const scheme of ids) {
        await page.evaluate(([m, s]) => (window as unknown as { applyScheme: (m: string, s: string) => void }).applyScheme(m, s), [mode, scheme]);
        // The plates ease between schemes; read them once they hold still.
        const plates = () => page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-edge]")].map((el) => getComputedStyle(el).getPropertyValue("--plate-top")).join("|"));
        let lastPlates = "";
        await expect.poll(async () => { const now = await plates(); const still = now === lastPlates; lastPlates = now; return still; }, { intervals: [100] }).toBe(true);
        const edges = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-edge]")].map((el) => {
          const parse = (c: string) => {
            const m = c.match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/);
            if (!m) throw new Error(`unparsed colour ${c}`);
            return { rgb: [Number(m[1]), Number(m[2]), Number(m[3])], a: m[4] === undefined ? 1 : Number(m[4]) };
          };
          const channel = (v: number) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
          const lum = ([r = 0, g = 0, b = 0]: number[]) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
          const ratio = (x: number[], y: number[]) => (Math.max(lum(x), lum(y)) + 0.05) / (Math.min(lum(x), lum(y)) + 0.05);
          const cs = getComputedStyle(el);
          let ground = [255, 255, 255];
          for (let p = el.parentElement; p; p = p.parentElement) {
            const bg = parse(getComputedStyle(p).backgroundColor);
            if (bg.a > 0) { ground = bg.rgb; break; }
          }
          // The edge is the border on a button and the outline on a field; whichever is drawn must be 1px or more.
          const border = Number.parseFloat(cs.borderTopWidth) >= 1 && cs.borderTopStyle !== "none";
          const width = border ? cs.borderTopWidth : cs.outlineWidth;
          const drawn = border || (cs.outlineStyle !== "none" && Number.parseFloat(cs.outlineWidth) >= 1);
          const colour = parse(border ? cs.borderTopColor : cs.outlineColor);
          const over = colour.rgb.map((v, i) => v * colour.a + (ground[i] ?? 0) * (1 - colour.a));
          // A button's edge sits on its own plate; a field's outline sits outside it, on the ground.
          const plate = el.classList.contains("ave-press") ? parse(cs.getPropertyValue("--plate-top").trim()).rgb : ground;
          return { name: el.dataset.edge ?? "", drawn, width, vsGround: ratio(over, ground), vsPlate: ratio(over, plate) };
        }));
        for (const edge of edges) {
          if (!edge.drawn) failures.push(`${scheme} ${edge.name} draws no edge (${edge.width})`);
          else if (Math.min(edge.vsGround, edge.vsPlate) < 3) failures.push(`${scheme} ${edge.name} edge ${Math.min(edge.vsGround, edge.vsPlate).toFixed(2)}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });
});
