import type { Locale } from "../../i18n/index.js";
import { translate } from "../../i18n/index.js";
import { escapeHtml } from "../../shared/escape-html.js";
import type { SharedDocument } from "./share-input.js";

const STYLE = `:root{color-scheme:light dark;--bg:#f9f9f9;--card:#fff;--fg:#0a0e12;--mu:#63676d;--ln:#818487;--de:#cb1b2a}
@media(prefers-color-scheme:dark){:root{--bg:#0d1117;--card:#161a20;--fg:#f6fbff;--mu:#9ba2a7;--ln:#787e85;--de:#ff7b72}}
*{box-sizing:border-box}html,body{height:100%;margin:0}body{background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif;display:grid;place-items:center;padding:1.25rem}
main{width:100%;max-width:20rem}h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:0 0 1rem;color:var(--mu);font-size:.875rem}p[role=alert]{color:var(--de)}
input,button{display:block;width:100%;height:3rem;border-radius:.6rem;font:inherit}input{border:1px solid var(--ln);background:var(--card);color:var(--fg);text-align:center;font-size:1.5rem;letter-spacing:.2em;margin-bottom:.75rem}
button{border:0;background:var(--fg);color:var(--bg);font-weight:600;cursor:pointer}:focus-visible{outline:2px solid var(--fg);outline-offset:2px}`;

function page(locale: Locale, title: string, body: string, style = STYLE): string {
  return `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style>${style}</style></head><body>${body}</body></html>`;
}

/** Korean when the browser prefers it to English, otherwise English. */
export function visitorLocale(acceptLanguage: string | undefined): Locale {
  const wanted = (acceptLanguage ?? "").split(",").map((entry) => {
    const [tag = "", ...parameters] = entry.trim().toLowerCase().split(";");
    const quality = Number(parameters.find((parameter) => parameter.trim().startsWith("q="))?.trim().slice(2) ?? 1);
    return { language: tag.split("-")[0], quality: Number.isFinite(quality) ? quality : 0 };
  }).filter(({ language }) => language === "ko" || language === "en");
  wanted.sort((left, right) => right.quality - left.quality);
  return wanted[0]?.language === "ko" ? "ko" : "en";
}

/** Says nothing about what is shared. */
export function numberPage(locale: Locale, problem?: "wrong" | "format"): string {
  const text = (key: string) => escapeHtml(translate(locale, `artifactShareVisitor.${key}`));
  return page(locale, translate(locale, "artifactShareVisitor.title"), `<main><h1>${text("title")}</h1><p id="hint">${text("hint")}</p>`
    + (problem ? `<p role="alert">${text(problem)}</p>` : "")
    + `<form method="post"><input name="n" type="text" inputmode="numeric" autocomplete="off" required autofocus aria-label="${text("title")}" aria-describedby="hint">`
    + `<button>${text("open")}</button></form></main>`);
}

export function endedPage(locale: Locale): string {
  const text = (key: string) => escapeHtml(translate(locale, `artifactShareVisitor.${key}`));
  return page(locale, translate(locale, "artifactShareVisitor.ended"), `<main><h1>${text("ended")}</h1><p>${text("endedHint")}</p></main>`);
}

/** Our page around the shared document, which runs in a frame without this page's origin. */
export function framePage(locale: Locale, title: string, { allowScripts, frameStyle = "" }: Pick<SharedDocument, "allowScripts" | "frameStyle">): string {
  const name = title || translate(locale, "artifactShareVisitor.untitled");
  return page(locale, name, `<iframe src="page" title="${escapeHtml(name)}" sandbox="${allowScripts ? "allow-scripts" : ""}" referrerpolicy="no-referrer"></iframe>`,
    `html,body{height:100%;margin:0}iframe{display:block;width:100%;height:100%;border:0;${frameStyle}}`);
}
