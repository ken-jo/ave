import { createElement, useMemo } from "react";
import {
  RENDER_HTML_PARTITION,
  RENDER_HTML_THEME_TOKEN_NAMES,
  renderHtmlPageAddress,
  type RenderHtmlThemeTokens,
} from "../../../shared/render-html-preview.js";
import { ShareArtifactButtons } from "../artifact-share/ShareArtifactButtons.js";
import type { ChatPreviewTarget } from "../preview/preview-targets.js";

function readThemeTokens(): RenderHtmlThemeTokens {
  const styles = window.getComputedStyle(document.documentElement);
  const tokens: RenderHtmlThemeTokens = {};
  for (const name of RENDER_HTML_THEME_TOKEN_NAMES) {
    const value = styles.getPropertyValue(`--${name}`).trim();
    if (value) tokens[name] = value;
  }
  return tokens;
}

/** A page the conversation made. Its scripts run in a guest of their own, which main keeps on this document and off the network. */
export function HtmlPageView({ target }: { target: Extract<ChatPreviewTarget, { kind: "html" }> }) {
  const { html } = target.payload;
  const title = target.payload.title ?? target.title;
  // Read once per page: a new address would start the page over.
  const { address, themeTokens } = useMemo(() => {
    const tokens = readThemeTokens();
    return { address: renderHtmlPageAddress(html, tokens), themeTokens: tokens };
  }, [html]);

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-background" data-testid="html-page-view">
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b px-3 py-2">
        <span className="min-w-0 flex-[1_1_8rem] truncate text-sm font-semibold" title={title}>{title}</span>
        <div className="flex max-w-full flex-wrap gap-2">
          <ShareArtifactButtons title={title} content={() => ({ kind: "html", html, allowScripts: true, themeTokens })} />
        </div>
      </div>
      {createElement("webview", {
        // A guest keeps the document it was attached with.
        key: address,
        "data-testid": "html-page-webview",
        title,
        src: address,
        partition: RENDER_HTML_PARTITION,
        webpreferences: "contextIsolation=yes, sandbox=yes, nodeIntegration=no, javascript=yes",
        className: "min-h-0 w-full flex-1 bg-background",
        style: { display: "flex", border: 0 },
      })}
    </div>
  );
}
