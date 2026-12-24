// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { checkShareStart } from "../../main/artifact-share/share-input.js";
import { renderHtmlPageAddress, renderHtmlThemeRule } from "../../shared/render-html-preview.js";
import { createRenderHtmlTool, type RenderHtmlResult } from "../render-html.js";

const themeTokens = { background: "0 0% 100%", foreground: "210 29% 5%", colorScheme: "light" as const };
afterEach(() => { document.open(); document.write("<!doctype html>"); document.close(); });

/** The page as its panel tab draws it and as its shared copy does. */
async function drawn(html: string): Promise<[panel: string, shared: string]> {
  const result = JSON.parse((await createRenderHtmlTool().execute({ html }, {} as never)).output) as RenderHtmlResult;
  const shared = checkShareStart({ mode: "private", minutes: 60, title: "Page", content: { kind: "html", html: result.html, themeTokens } });
  const address = renderHtmlPageAddress(result.html, themeTokens);
  return [decodeURIComponent(address.slice(address.indexOf(",") + 1)), shared?.document.html ?? ""];
}

function colors(page: string): [text: string, background: string] {
  document.open();
  document.write(page);
  document.close();
  const { color, backgroundColor } = getComputedStyle(document.body);
  return [color, backgroundColor];
}

it.each([
  ["without colours of its own has the theme's", "<p>x</p>", ["rgb(9, 13, 16)", "rgb(255, 255, 255)"]],
  ["with colours on its root only stays readable", "<style>html{color:#fff;background:#111}</style><p>x</p>", ["rgb(9, 13, 16)", "rgb(255, 255, 255)"]],
  ["with its own colours keeps them", "<style>body{color:#eee;background:#111}</style><p>x</p>", ["rgb(238, 238, 238)", "rgb(17, 17, 17)"]],
])("a page %s, in the panel and shared", async (_what, html, expected) => {
  const [panel, shared] = await drawn(html);
  expect(colors(panel)).toEqual(expected);
  expect(shared).toBe(panel);
});

it.each([
  ["takes a theme inserted before its own sheets", "<p>x</p>", ["rgb(255, 255, 255)", "rgb(0, 0, 0)"]],
  ["keeps its own colours over an inserted theme", "<style>body{color:#eee;background:#111}</style><p>x</p>", ["rgb(238, 238, 238)", "rgb(17, 17, 17)"]],
  ["keeps its own theme values over an inserted theme", "<style>:root{--foreground:0 0% 0%;--background:0 0% 100%}</style><p>x</p>", ["rgb(0, 0, 0)", "rgb(255, 255, 255)"]],
])("an open page %s", async (_what, html, expected) => {
  const [panel] = await drawn(html);
  const inserted = `<style>${renderHtmlThemeRule({ background: "0 0% 0%", foreground: "0 0% 100%", colorScheme: "dark" })}</style>`;
  expect(colors(panel.replace("<style", () => `${inserted}<style`))).toEqual(expected);
});

it("draws controls in the look of the app, not in the one of the browser", async () => {
  for (const page of await drawn("<button>x</button>")) {
    expect(page).toContain("color-scheme:light;");
    expect(page).not.toContain("light dark");
  }
});
