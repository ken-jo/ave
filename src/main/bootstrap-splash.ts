// Load the real renderer only after IPC registration; keep the splash visible long enough to avoid flicker.
import type { WebContents } from "electron";
import { DEFAULT_LOCALE, translate, tryLoadLocaleMessages, type Locale } from "../i18n/index.js";
import { getAveAppVersion } from "../shared/app-version.js";
import { getMainWindow } from "./app-state.js";
import { sleep } from "../shared/abortable-deadline.js";
import { MOTION_EASE, MOTION_MS } from "../ui/renderer/theme/design-tokens.js";
import { splashPanelCss, splashPanelHtml, type SPLASH_HANDOFF_STATUS_KEY } from "./bootstrap-splash-markup.js";
import { escapeHtml } from "../shared/escape-html.js";
import type { MainWindow } from "./main-window-host.js";

const BOOTSTRAP_IDLE_STATUS_KEYS = [
  "be_main.bootstrapStatusLoadingSettingsAndMemory",
  "be_main.bootstrapStatusVerifyingPluginIntegrity",
  "be_main.bootstrapStatusSyncingMarketplace",
  "be_main.bootstrapStatusOpeningWorkspace",
] as const;
type SplashStatusKey = "be_main.splashCheckingCerts" | "be_main.splashLoadingSettings" | typeof SPLASH_HANDOFF_STATUS_KEY
  | "shellExecution.homePrivacyHelperUnavailable";

const BOOTSTRAP_MESSAGE_MIN_VISIBLE_MS = 500;
const BOOTSTRAP_SPLASH_MIN_VISIBLE_MS = 500;
const splashDocuments = new WeakMap<WebContents, { url: string; locale: Locale; shownAt: number }>();

export function isBootstrapSplashUrl(contents: WebContents, url: string): boolean {
  return splashDocuments.get(contents)?.url === url;
}

export async function waitForMinimumBootstrapSplash(win: MainWindow) {
  if (win.isDestroyed()) return;
  const splash = splashDocuments.get(win.webContents);
  if (!splash) return;
  const remaining = BOOTSTRAP_SPLASH_MIN_VISIBLE_MS - (Date.now() - splash.shownAt);
  if (remaining > 0) {
    await sleep(remaining);
  }
}

function renderBootstrapSplash(locale: Locale): string {
  const initialStatus = translate(locale, "be_main.bootstrapStatusPreparingRuntime");
  const messages = [initialStatus, ...BOOTSTRAP_IDLE_STATUS_KEYS.map((key) => translate(locale, key))];
  return `<!DOCTYPE html>
<html lang="${locale}"><head><meta charset="utf-8"><title>Ave</title>
<style>
  /* font-family mirrors HOST_FONT_STACK (src/shared/host-font-stack.ts) — issue #556. Inline minified
     form (no space after comma) is intentional for splash byte-budget; test invariant
     whitespace-normalizes before equality check. */
  html,body{margin:0;height:100%;background:#f3f3f3;color:#2c2c2c;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Apple SD Gothic Neo","Noto Sans KR","Malgun Gothic",sans-serif}
  body{overflow:hidden}
${splashPanelCss()}

  /* This document's own ground and entrance. The panel above is the one index.html's #root repeats until React's first
     commit (bootstrap-splash-markup.ts); the ground, the fade-in and the version lines are this document's alone. */
  /* Light shell (default) — cherry-blossom radial gradient */
  .wrap{
    background:radial-gradient(circle at 62% 34%,rgba(255,255,255,.94),rgba(255,220,228,.74) 34%,rgba(255,180,198,.68) 68%,rgba(255,255,255,.82));
    background-size:cover;
    opacity:0;
    animation:ave-splash-enter ${MOTION_MS.base}ms ${MOTION_EASE.enter} both;
  }
  .version{
    position:fixed;right:14px;bottom:10px;
    color:rgba(44,44,44,.5);font-size:10px;line-height:1.35;
    font-variant-numeric:tabular-nums;letter-spacing:.02em;
    text-align:right;opacity:.85;
    display:flex;flex-direction:column;gap:1px;
  }
  .version span{display:block}

  @keyframes ave-splash-enter{from{opacity:0}to{opacity:1}}

  /* Dark OS preference — swaps the gradient to a deep plum so the splash doesn't flash bright before a dark bundle
     paints in the renderer. */
  @media (prefers-color-scheme: dark){
    html,body{background:#0d0a14;color:#f0e6ff}
    .wrap{background:radial-gradient(circle at 62% 34%,rgba(70,28,52,.92),rgba(80,30,55,.82) 34%,rgba(50,18,42,.86) 68%,rgba(18,10,28,.96))}
    .version{color:rgba(240,230,255,.5)}
  }

  /* Saved appearance is applied by preload before this document's first paint. */
  html[data-shell],html[data-shell] body,html[data-shell] .wrap{
    background:hsl(var(--background));color:hsl(var(--foreground))
  }
  html[data-shell] .version{color:hsl(var(--muted-foreground))}

  /* A window with material (data-glass) shows the bare material edge to edge, as the app's first frame does: no tint,
     no card, no plate. These rules come after the saved-appearance ones above, which they must outrank. Reduced
     transparency keeps the opaque ground the window itself then paints, edge to edge, on the root alone; the app's
     #root paints the same ground until React mounts (styles.css). */
  html[data-glass],html[data-glass] body,html[data-glass] .wrap{background:transparent}
  html[data-glass] .version{color:hsl(var(--foreground));opacity:1;text-shadow:none}
  @media (prefers-reduced-transparency: reduce){
    html[data-glass]{background:hsl(var(--background))}
  }

  /* Reduced motion: the splash is simply there. */
  @media (prefers-reduced-motion: reduce){
    .wrap{animation:none;opacity:1}
  }
</style></head><body>
  <div class="wrap ave-splash-stage">
    ${splashPanelHtml({ id: "status", html: escapeHtml(initialStatus) })}
  </div>
  <div class="version" aria-label="${escapeHtml(translate(locale, "be_main.splashVersionLabel"))}">
    <span>Ave v${getAveAppVersion()}</span>
    <span>Electron v${process.versions.electron ?? ""}</span>
    <span>Node v${process.versions.node ?? ""}</span>
    <span>Chromium v${process.versions.chrome ?? ""}</span>
    <span>V8 v${process.versions.v8 ?? ""}</span>
  </div>
  <script>
    const messages = ${JSON.stringify(messages).replace(/</g, "\\u003c")};
    const statusEl = document.getElementById("status");
    let cycleI = 0;
    let cycleTimer = null;
    let overridden = false;

    /* Main process can drive status directly at real boot-phase transitions.
       When called, the idle cycle stops so the splash text never "jitters"
       backwards once the bootstrap pipeline starts reporting. */
    window.__aveSetSplashStatus = (msg) => {
      overridden = true;
      if (statusEl && typeof msg === "string") statusEl.textContent = msg;
      if (cycleTimer) { clearInterval(cycleTimer); cycleTimer = null; }
    };

    /* Fallback idle cycle for the gap between main()'s phase emits.
       Bounded so it doesn't outlive the splash. */
    cycleTimer = setInterval(() => {
      if (overridden) return;
      cycleI = (cycleI + 1) % messages.length;
      if (statusEl) statusEl.textContent = messages[cycleI];
    }, ${BOOTSTRAP_MESSAGE_MIN_VISIBLE_MS});

    window.addEventListener("beforeunload", () => {
      if (cycleTimer) clearInterval(cycleTimer);
    });
  </script>
</body></html>`;
}

export async function loadBootstrapSplash(win: MainWindow, requestedLocale: Locale): Promise<void> {
  const locale = await tryLoadLocaleMessages(requestedLocale) ? requestedLocale : DEFAULT_LOCALE;
  if (win.isDestroyed()) return;
  const url = `data:text/html;charset=utf-8,${encodeURIComponent(renderBootstrapSplash(locale))}`;
  // Preload requests appearance during navigation. Authorize this document before calling loadURL.
  splashDocuments.set(win.webContents, { url, locale, shownAt: Date.now() });
  await win.loadURL(url);
}

// Push a status message to the splash window from the main process. Best-effort — silently no-ops if the splash has already navigated away to the real
// renderer or if executeJavaScript rejects.
export function updateSplashStatus(key: SplashStatusKey): void {
  const mainWindow = getMainWindow();
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const contents = mainWindow.webContents;
  const splash = splashDocuments.get(contents);
  if (!splash || contents.getURL() !== splash.url) return;
  const escaped = JSON.stringify(translate(splash.locale, key));
  contents
    .executeJavaScript(`window.__aveSetSplashStatus && window.__aveSetSplashStatus(${escaped})`)
    .catch(() => { /* splash window already replaced or page is mid-navigation */ });
}
