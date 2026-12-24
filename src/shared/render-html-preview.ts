import { escapeHtml } from "./escape-html.js";

export const RENDER_HTML_PARTITION = "ave-render-html";

export const RENDER_HTML_THEME_TOKEN_NAMES = [
  "background",
  "foreground",
  "card",
  "card-foreground",
  "primary",
  "primary-foreground",
  "secondary",
  "secondary-foreground",
  "muted",
  "muted-foreground",
  "accent",
  "accent-foreground",
  "border",
  "input",
  "ring",
  "destructive",
  "destructive-foreground",
  "warning",
  "success",
  "info",
] as const;

type RenderHtmlThemeTokenName = (typeof RENDER_HTML_THEME_TOKEN_NAMES)[number];
export type RenderHtmlThemeTokens = Partial<Record<RenderHtmlThemeTokenName, string>> & {
  /** The look the values belong to; a page's own controls and scroll bars follow it. */
  colorScheme?: "light" | "dark";
};

const DEFAULT_RENDER_HTML_THEME_TOKENS: Required<RenderHtmlThemeTokens> = {
  colorScheme: "light",
  background: "0 0% 100%",
  foreground: "222.2 84% 4.9%",
  card: "0 0% 100%",
  "card-foreground": "222.2 84% 4.9%",
  primary: "338 78% 68%",
  "primary-foreground": "0 0% 100%",
  secondary: "210 40% 96.1%",
  "secondary-foreground": "222.2 47.4% 11.2%",
  muted: "210 40% 96.1%",
  "muted-foreground": "215.4 16.3% 46.9%",
  accent: "210 40% 96.1%",
  "accent-foreground": "222.2 47.4% 11.2%",
  border: "214.3 31.8% 91.4%",
  input: "214.3 31.8% 91.4%",
  ring: "338 78% 68%",
  destructive: "0 84.2% 60.2%",
  "destructive-foreground": "0 0% 100%",
  warning: "38 92% 50%",
  success: "142 71% 45%",
  info: "199 89% 48%",
};

function isSafeCssTokenValue(value: string): boolean {
  const trimmed = value.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= 160 &&
    !/[;{}<>]/.test(trimmed) &&
    /^[\w\s.%#(),+\-/]+$/.test(trimmed)
  );
}

export function normalizeThemeTokens(candidate: unknown): RenderHtmlThemeTokens | undefined {
  if (!candidate || typeof candidate !== "object") return undefined;
  const input = candidate as Record<string, unknown>;
  const out: RenderHtmlThemeTokens = {};
  for (const name of RENDER_HTML_THEME_TOKEN_NAMES) {
    const value = input[name];
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!isSafeCssTokenValue(trimmed)) continue;
    out[name] = trimmed;
  }
  if (input.colorScheme === "light" || input.colorScheme === "dark") out.colorScheme = input.colorScheme;
  return Object.keys(out).length > 0 ? out : undefined;
}

function themeDeclarations(themeTokens?: RenderHtmlThemeTokens): string {
  const merged = { ...DEFAULT_RENDER_HTML_THEME_TOKENS, ...(themeTokens ?? {}) };
  const values = RENDER_HTML_THEME_TOKEN_NAMES.map((name) => `--${name}:${merged[name]};`).join("");
  // A page with another scheme than its holder gets the browser's own ground, so the page's rule does not count here.
  return `${values}color-scheme:${merged.colorScheme} !important;color:hsl(var(--foreground));`;
}

/** The style of the element that holds a page. The page paints no ground of its own, and shows this one only while both have the same scheme. */
export function renderHtmlGroundStyle(themeTokens?: RenderHtmlThemeTokens): string {
  const { background, colorScheme } = { ...DEFAULT_RENDER_HTML_THEME_TOKENS, ...(themeTokens ?? {}) };
  return `color-scheme:${colorScheme};background:hsl(${background});`;
}

/** The theme for a page already open. Inserted, it comes before the page's sheets: it wins over the zero-weight rule the
 * page started with, and any rule of the page's own wins over it, but for the scheme. */
export function renderHtmlThemeRule(themeTokens: RenderHtmlThemeTokens): string {
  return `html{${themeDeclarations(themeTokens)}}`;
}

function buildRenderHtmlThemeStyle(themeTokens?: RenderHtmlThemeTokens): string {
  return (
    `<style id="ave-render-html-theme">` +
    `:where(html){${themeDeclarations(themeTokens)}}` +
    // No background here: on the body it would cover one the page gives its root, on the root it would frame one the page gives its body.
    `html,body{min-height:100%;}` +
    `body{margin:0;font-family:ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;}` +
    `</style>`
  );
}

function buildRenderHtmlCspMeta(allowScripts: boolean): string {
  const directives = [
    "default-src 'none'",
    allowScripts ? "script-src 'unsafe-inline' 'unsafe-eval'" : "",
    "style-src 'unsafe-inline' data:",
    "img-src data:",
    "font-src data:",
    "base-uri 'none'",
    "form-action 'none'",
  ].filter(Boolean).join("; ");
  return `<meta http-equiv="Content-Security-Policy" content="${escapeHtml(directives)}">`;
}

/** A print dialog of the system holds the whole app until it is answered, so a page's print does nothing. Runs before the page's first script. */
const NO_PRINT_SCRIPT = "<script>{const run=Document.prototype.execCommand;window.print=()=>{};"
  + "Document.prototype.execCommand=function(name,...rest){return String(name).toLowerCase()!==\"print\"&&run.call(this,name,...rest)}}</script>";

/** What every page with scripts starts with. */
const SCRIPTED_PAGE_START = `<!doctype html><html><head>${buildRenderHtmlCspMeta(true)}${NO_PRINT_SCRIPT}`;

function extractTagInner(html: string, tagName: "head" | "body"): string | null {
  const match = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, "i").exec(html);
  return match?.[1] ?? null;
}

function extractRenderHtmlDocumentParts(html: string): { head: string; body: string } {
  const head = extractTagInner(html, "head") ?? "";
  const body = extractTagInner(html, "body");
  if (body !== null) {
    return { head, body };
  }

  const bodyOnly = html
    .replace(/<!doctype[^>]*>/gi, "")
    .replace(/<\/?html\b[^>]*>/gi, "")
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/i, "")
    .replace(/<\/?body\b[^>]*>/gi, "");

  return { head, body: bodyOnly };
}

export function wrapRenderHtmlDocument(
  html: string,
  options: {
    allowScripts?: boolean;
    themeTokens?: RenderHtmlThemeTokens;
  } = {},
): string {
  const start = options.allowScripts ? SCRIPTED_PAGE_START : `<!doctype html><html><head>${buildRenderHtmlCspMeta(false)}`;
  const themeStyle = buildRenderHtmlThemeStyle(options.themeTokens);
  const { head, body } = extractRenderHtmlDocumentParts(html);
  return `${start}${themeStyle}${head}</head><body>${body}</body></html>`;
}

/** Every page address starts like this, so main can tell a page that carries its policy from any other document. */
export const RENDER_HTML_ADDRESS_START = `data:text/html;charset=utf-8,${encodeURIComponent(SCRIPTED_PAGE_START)}`;

/** The address of a rendered page: the whole document, so that showing it asks nobody for anything. */
export function renderHtmlPageAddress(html: string, themeTokens?: RenderHtmlThemeTokens): string {
  const page = wrapRenderHtmlDocument(html, { allowScripts: true, themeTokens });
  // Half of a surrogate pair cannot be encoded.
  return `data:text/html;charset=utf-8,${encodeURIComponent(page.replace(/\p{Surrogate}/gu, "\uFFFD"))}`;
}
