// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { checkShareStart } from "../../main/artifact-share/share-input.js";
import { renderHtmlPageAddress, renderHtmlThemeRule } from "../../shared/render-html-preview.js";
import { createRenderHtmlTool, type RenderHtmlResult } from "../render-html.js";

const light = { background: "0 0% 100%", foreground: "210 29% 5%", colorScheme: "light" } as const;
const dark = { background: "210 29% 5%", foreground: "0 0% 100%", colorScheme: "dark" } as const;
const INK = "rgb(9, 13, 16)";
const WHITE = "rgb(255, 255, 255)";
/** Neither the root nor the body paints: what holds the page shows through. */
const GROUND = "rgba(0, 0, 0, 0)";
afterEach(() => { document.open(); document.write("<!doctype html>"); document.close(); });

/** The page as its panel tab draws it and as its shared copy does. */
async function drawn(html: string, themeTokens: typeof light | typeof dark): Promise<[panel: string, shared: string]> {
  const result = JSON.parse((await createRenderHtmlTool().execute({ html }, {} as never)).output) as RenderHtmlResult;
  const shared = checkShareStart({ mode: "private", minutes: 60, title: "Page", content: { kind: "html", html: result.html, themeTokens } });
  const address = renderHtmlPageAddress(result.html, themeTokens);
  return [decodeURIComponent(address.slice(address.indexOf(",") + 1)), shared?.document.html ?? ""];
}

/** The text's colour, and the background that fills the view: the root's, or else the body's. */
function colors(page: string): [text: string, view: string] {
  document.open();
  document.write(page);
  document.close();
  const root = getComputedStyle(document.documentElement).backgroundColor;
  const text = getComputedStyle(document.querySelector("h1") ?? document.body).color;
  return [text, root === GROUND ? getComputedStyle(document.body).backgroundColor : root];
}

it.each([
  ["no colours", "<h1>x</h1>", [INK, GROUND], [WHITE, GROUND]],
  ["a root background and body text", "<style>html{background:#111}body{color:#eee}</style><h1>x</h1>", ["rgb(238, 238, 238)", "rgb(17, 17, 17)"]],
  ["root colours and a heading's own", "<style>:root{background:#fff;color:#222}h1{color:#111}</style><h1>x</h1>", ["rgb(17, 17, 17)", WHITE]],
  ["root colours only", "<style>html{background:#111;color:#fff}</style><h1>x</h1>", [WHITE, "rgb(17, 17, 17)"]],
  ["body colours and a margin", "<style>body{margin:2rem;background:#111;color:#eee}</style><h1>x</h1>", ["rgb(238, 238, 238)", "rgb(17, 17, 17)"]],
  ["a body background only", "<style>body{background:#777}</style><h1>x</h1>", [INK, "rgb(119, 119, 119)"], [WHITE, "rgb(119, 119, 119)"]],
  ["body text only", "<style>body{color:#222}</style><h1>x</h1>", ["rgb(34, 34, 34)", GROUND]],
])("a page with %s, in the panel and shared", async (_what, html, inLight, inDark = inLight) => {
  for (const [theme, other, expected] of [[light, dark, inLight], [dark, light, inDark]] as const) {
    const [panel, shared] = await drawn(html, theme);
    expect(colors(panel)).toEqual(expected);
    expect(shared).toBe(panel);
    // Opened with the other theme and given this one later, before its own sheets, it looks the same.
    const [opened] = await drawn(html, other);
    expect(colors(opened.replace("<style", () => `<style>${renderHtmlThemeRule(theme)}</style><style`))).toEqual(expected);
  }
});

it.each([
  ["no scheme", "<button>x</button>"],
  ["a scheme that follows the browser", "<style>:root{color-scheme:light dark}</style><button>x</button>"],
])("a page with %s has the one of what holds it", async (_what, html) => {
  for (const [theme, other] of [[light, dark], [dark, light]] as const) {
    const [panel, shared] = await drawn(html, theme);
    const [opened] = await drawn(html, other);
    for (const page of [panel, shared, opened.replace("<style", () => `<style>${renderHtmlThemeRule(theme)}</style><style`)]) {
      colors(page);
      expect(getComputedStyle(document.documentElement).getPropertyValue("color-scheme")).toBe(theme.colorScheme);
    }
  }
});

it.each([
  { kind: "markdown", html: "<p>x</p>" },
  { kind: "image", dataUrl: "data:image/png;base64,AAAA" },
])("a shared $kind follows the look of the visitor", (content) => {
  colors(checkShareStart({ mode: "private", minutes: 60, title: "Page", content })?.document.html ?? "");
  expect(getComputedStyle(document.documentElement).getPropertyValue("color-scheme")).toBe("light dark");
});

it("a page cannot open the print dialog, and keeps its other commands", async () => {
  const view = document.defaultView as Window & typeof globalThis;
  const print = vi.fn();
  const command = vi.fn(() => true);
  view.print = print;
  view.Document.prototype.execCommand = command;
  for (const page of await drawn("<script>print(); document.execCommand('Print'); document.title = String(document.execCommand('copy', false, 'x'));</script>", light)) {
    colors(page);
    expect(document.title).toBe("true");
    expect(print).not.toHaveBeenCalled();
    expect(command.mock.calls).toEqual([["copy", false, "x"]]);
    command.mockClear();
    view.print = print;
    view.Document.prototype.execCommand = command;
  }
});

it("a page may have a function of its own called print", async () => {
  const [page] = await drawn("<script>function print(text) { document.title = text; } print('own');</script>", light);
  colors(page);
  expect(document.title).toBe("own");
});
