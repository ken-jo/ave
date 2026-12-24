// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { checkShareStart } from "../../main/artifact-share/share-input.js";
import { renderHtmlPageAddress } from "../../shared/render-html-preview.js";
import { createRenderHtmlTool, type RenderHtmlResult } from "../render-html.js";

const themeTokens = { background: "0 0% 100%", foreground: "210 29% 5%" };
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
