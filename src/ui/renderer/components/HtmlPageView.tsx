import { createElement, useLayoutEffect, useRef, useState } from "react";
import {
  RENDER_HTML_PARTITION,
  RENDER_HTML_THEME_TOKEN_NAMES,
  renderHtmlPageAddress,
  renderHtmlThemeRule,
  type RenderHtmlThemeTokens,
} from "../../../shared/render-html-preview.js";
import { ShareArtifactButtons } from "../artifact-share/ShareArtifactButtons.js";
import { useTranslation } from "../../../i18n/react.js";
import { useOptionalTheme } from "../theme/ThemeProvider.js";
import type { ChatPreviewTarget } from "../preview/preview-targets.js";
import { isRemoteMainWindow } from "../utils/main-window-role.js";

function readThemeTokens(): RenderHtmlThemeTokens {
  const styles = window.getComputedStyle(document.documentElement);
  const tokens: RenderHtmlThemeTokens = { colorScheme: document.documentElement.dataset.shell === "dark" ? "dark" : "light" };
  for (const name of RENDER_HTML_THEME_TOKEN_NAMES) {
    const value = styles.getPropertyValue(`--${name}`).trim();
    if (value) tokens[name] = value;
  }
  return tokens;
}

interface PageGuestElement extends HTMLElement {
  insertCSS(css: string): Promise<string>;
  removeInsertedCSS(key: string): Promise<void>;
}

/** The page's own guest. It keeps the address it was attached with, whose theme is the one of that moment; a later theme is inserted, so the page goes on. */
function PageGuest({ html, title, themeTokens }: { html: string; title: string; themeTokens: RenderHtmlThemeTokens }) {
  const [start] = useState(() => ({ address: renderHtmlPageAddress(html, themeTokens), rule: renderHtmlThemeRule(themeTokens) }));
  const guest = useRef<PageGuestElement | null>(null);
  const rule = renderHtmlThemeRule(themeTokens);
  const wanted = useRef(rule);
  const update = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    const element = guest.current;
    if (!element) return;
    // A guest takes a rule only once its document is there.
    const onReady = () => {
      let shown = start.rule;
      let key: string | undefined;
      let turn = Promise.resolve();
      update.current = () => {
        turn = turn.then(async () => {
          const next = wanted.current;
          if (next === shown) return;
          const earlier = key;
          key = next === start.rule ? undefined : await element.insertCSS(next);
          shown = next;
          if (earlier !== undefined) await element.removeInsertedCSS(earlier);
        }).catch((error: unknown) => console.error("a page did not take the theme", error));
      };
      update.current();
    };
    element.addEventListener("dom-ready", onReady);
    return () => {
      element.removeEventListener("dom-ready", onReady);
      update.current = null;
    };
  }, [start]);
  useLayoutEffect(() => {
    wanted.current = rule;
    update.current?.();
  }, [rule]);

  return createElement("webview", {
    ref: guest,
    "data-testid": "html-page-webview",
    title,
    src: start.address,
    partition: RENDER_HTML_PARTITION,
    webpreferences: "contextIsolation=yes, sandbox=yes, nodeIntegration=no, javascript=yes",
    className: "min-h-0 w-full flex-1 bg-background",
    style: { display: "flex", border: 0 },
  });
}

/** A page the conversation made. Its scripts run in a guest of their own, which main keeps on this document and off the network. */
export function HtmlPageView({ target }: { target: Extract<ChatPreviewTarget, { kind: "html" }> }) {
  const { t } = useTranslation();
  const { html } = target.payload;
  const title = target.payload.title ?? target.title;
  // Draws again once a new theme is on the document.
  useOptionalTheme();
  const themeTokens = readThemeTokens();

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-background" data-testid="html-page-view">
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b px-3 py-2">
        <span className="min-w-0 flex-[1_1_8rem] truncate text-body-sm font-semibold" title={title}>{title}</span>
        <div className="flex max-w-full flex-wrap gap-2">
          <ShareArtifactButtons title={title} content={() => ({ kind: "html", html, themeTokens })} />
        </div>
      </div>
      {/* The window of an opened computer has no guests: the page would stay empty. */}
      {isRemoteMainWindow()
        ? <p className="px-3 py-4 text-body-sm text-muted-foreground" role="status">{t("formatIpcError.onlyAtThisComputer")}</p>
        : <PageGuest key={html} html={html} title={title} themeTokens={themeTokens} />}
    </div>
  );
}
