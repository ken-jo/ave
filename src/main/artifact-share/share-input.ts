import { wrapRenderHtmlInlineFrameDocument, RENDER_HTML_THEME_TOKEN_NAMES, type RenderHtmlThemeTokens } from "../../shared/render-html-preview.js";
import {
  ARTIFACT_SHARE_MINUTES,
  type ArtifactShareContent,
  type ArtifactShareMinutes,
  type ArtifactShareMode,
} from "../../shared/artifact-share.js";

const MAX_CONTENT_CHARS = 14 * 1024 * 1024;
const MAX_TITLE_CHARS = 200;
const IMAGE_DATA_URL = /^data:image\/(?:png|jpeg|gif|webp|avif|bmp|svg\+xml|x-icon|vnd\.microsoft\.icon);base64,[A-Za-z0-9+/]+={0,2}$/u;
const CSS_TOKEN_VALUE = /^[\w\s.%#(),+\-/]{1,160}$/u;

const MARKDOWN_STYLE = `<style>:root{color-scheme:light dark}html,body{background:#fff;color:#0a0e12}
body{font:16px/1.65 system-ui,sans-serif;overflow-wrap:anywhere}main{max-width:46rem;margin:0 auto;padding:2rem 1.25rem}
img,svg{max-width:100%;height:auto}pre{overflow:auto;padding:.9rem;border-radius:.5rem;background:#80808020}code{font-family:ui-monospace,Consolas,monospace;font-size:.9em}
table{border-collapse:collapse;display:block;overflow:auto}th,td{border:1px solid #80808060;padding:.35rem .7rem}blockquote{margin-inline:0;padding-inline-start:1rem;border-inline-start:3px solid #80808080}
@media(prefers-color-scheme:dark){html,body{background:#0d1117;color:#f6fbff}a{color:#58a6ff}}</style>`;

const IMAGE_STYLE = "<style>:root{color-scheme:light dark}html,body{height:100%;background:#808080}body{display:grid;place-items:center}img{max-width:100%;max-height:100vh}</style>";

/** The one document a share serves, built once from what the person saw. It refers to nothing outside itself. */
export interface SharedDocument {
  readonly title: string;
  readonly html: string;
  readonly allowScripts: boolean;
}

export interface CheckedShareStart {
  readonly mode: ArtifactShareMode;
  readonly minutes: ArtifactShareMinutes;
  readonly document: SharedDocument;
}

function themeTokensOf(value: unknown): RenderHtmlThemeTokens | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const given = value as Record<string, unknown>;
  const tokens: RenderHtmlThemeTokens = {};
  for (const name of RENDER_HTML_THEME_TOKEN_NAMES) {
    const token = given[name];
    if (typeof token === "string" && CSS_TOKEN_VALUE.test(token)) tokens[name] = token;
  }
  return tokens;
}

function documentOf(content: ArtifactShareContent): Omit<SharedDocument, "title"> | null {
  if (content.kind === "html" && typeof content.html === "string" && content.html.length <= MAX_CONTENT_CHARS) {
    const allowScripts = content.allowScripts === true;
    return { allowScripts, html: wrapRenderHtmlInlineFrameDocument(content.html, { allowScripts, themeTokens: themeTokensOf(content.themeTokens) }) };
  }
  if (content.kind === "markdown" && typeof content.html === "string" && content.html.length <= MAX_CONTENT_CHARS) {
    return { allowScripts: false, html: wrapRenderHtmlInlineFrameDocument(`<head>${MARKDOWN_STYLE}</head><body><main>${content.html}</main></body>`) };
  }
  if (content.kind === "image" && typeof content.dataUrl === "string" && content.dataUrl.length <= MAX_CONTENT_CHARS && IMAGE_DATA_URL.test(content.dataUrl)) {
    return { allowScripts: false, html: wrapRenderHtmlInlineFrameDocument(`<head>${IMAGE_STYLE}</head><body><img alt="" src="${content.dataUrl}"></body>`) };
  }
  return null;
}

export function checkShareStart(value: unknown): CheckedShareStart | null {
  if (typeof value !== "object" || value === null) return null;
  const { mode, minutes, title, content } = value as Record<string, unknown>;
  if (mode !== "private" && mode !== "public") return null;
  if (!ARTIFACT_SHARE_MINUTES.some((allowed) => allowed === minutes)) return null;
  if (typeof title !== "string" || typeof content !== "object" || content === null) return null;
  const document = documentOf(content as ArtifactShareContent);
  return document && { mode, minutes: minutes as ArtifactShareMinutes, document: { ...document, title: title.trim().slice(0, MAX_TITLE_CHARS) } };
}
