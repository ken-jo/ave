// Load the real renderer only after IPC registration; keep the splash visible long enough to avoid flicker.
import type { WebContents } from "electron";
import { DEFAULT_LOCALE, translate, tryLoadLocaleMessages, type Locale } from "../i18n/index.js";
import { AVE_LOGO_PATH, AVE_LOGO_VIEW_BOX } from "../shared/ave-logo.js";
import { getAveAppVersion } from "../shared/app-version.js";
import { getMainWindow } from "./app-state.js";
import { sleep } from "../shared/abortable-deadline.js";
import { MOTION_EASE, MOTION_MS } from "../ui/renderer/theme/design-tokens.js";
import { SPLASH_BRAND, SPLASH_GLASS_TINT_FLOOR } from "../shared/bootstrap-splash-palette.js";
import { escapeHtml } from "../shared/escape-html.js";
import type { MainWindow } from "./main-window-host.js";

const BOOTSTRAP_IDLE_STATUS_KEYS = [
  "be_main.bootstrapStatusLoadingSettingsAndMemory",
  "be_main.bootstrapStatusVerifyingPluginIntegrity",
  "be_main.bootstrapStatusSyncingMarketplace",
  "be_main.bootstrapStatusOpeningWorkspace",
] as const;
type SplashStatusKey = "be_main.splashCheckingCerts" | "be_main.splashLoadingSettings" | "be_main.splashOpeningWorkspace";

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

  /* Light shell (default) — cherry-blossom radial gradient + vivid red wordmark */
  .wrap{
    box-sizing:border-box;display:flex;align-items:center;justify-content:center;
    min-height:100vh;padding:28px;
    background:radial-gradient(circle at 62% 34%,rgba(255,255,255,.94),rgba(255,220,228,.74) 34%,rgba(255,180,198,.68) 68%,rgba(255,255,255,.82));
    background-size:cover;
    opacity:0;
    animation:ave-splash-enter ${MOTION_MS.base}ms ${MOTION_EASE.enter} both;
  }
  .panel{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px}
  /* The logo sits above the wordmark with no overlap. */
  .logo{
    width:96px;height:auto;
    filter:drop-shadow(0 8px 18px rgba(217,0,255,.18));
  }
  .name{margin:0;color:${SPLASH_BRAND.light};font-size:26px;font-weight:650;line-height:1;letter-spacing:0}
  .status{min-height:18px;margin:8px 0 0;color:rgba(239,11,76,.62);font-size:12px;line-height:18px;text-align:center;transition:opacity ${MOTION_MS.base}ms ${MOTION_EASE.standard}}
  .dots{display:flex;gap:6px;margin-top:10px}
  .dot{
    width:6px;height:6px;border-radius:999px;background:${SPLASH_BRAND.light};
    /* The app is working: the one loop it may show, the same pulse as the renderer's working marks, offset per dot. */
    animation:ave-splash-pulse ${MOTION_MS.loop}ms ${MOTION_EASE.standard} infinite;
  }
  .dot:nth-child(2){animation-delay:${MOTION_MS.loop / 6}ms}
  .dot:nth-child(3){animation-delay:${MOTION_MS.loop / 3}ms}
  .version{
    position:fixed;right:14px;bottom:10px;
    color:rgba(44,44,44,.5);font-size:10px;line-height:1.35;
    font-variant-numeric:tabular-nums;letter-spacing:.02em;
    text-align:right;opacity:.85;
    display:flex;flex-direction:column;gap:1px;
  }
  .version span{display:block}

  @keyframes ave-splash-enter{from{opacity:0}to{opacity:1}}
  @keyframes ave-splash-pulse{0%,100%{opacity:1}50%{opacity:.45}}

  /* Dark OS preference — keeps the brand red mark but swaps the gradient
     to a deep plum so the splash doesn't flash bright before a dark
     bundle paints in the renderer. */
  @media (prefers-color-scheme: dark){
    html,body{background:#0d0a14;color:#f0e6ff}
    .wrap{background:radial-gradient(circle at 62% 34%,rgba(70,28,52,.92),rgba(80,30,55,.82) 34%,rgba(50,18,42,.86) 68%,rgba(18,10,28,.96))}
    .name{color:${SPLASH_BRAND.dark}}
    .status{color:rgba(255,141,178,.72)}
    .dot{background:${SPLASH_BRAND.dark}}
    .version{color:rgba(240,230,255,.5)}
  }

  /* Saved appearance is applied by preload before this document's first paint. The brand marks follow the app's
     shell, not the OS preference above. */
  html[data-shell],html[data-shell] body,html[data-shell] .wrap{
    background:hsl(var(--background));color:hsl(var(--foreground))
  }
  html[data-shell] .status,html[data-shell] .version{color:hsl(var(--muted-foreground))}
  html[data-shell="light"] .name{color:${SPLASH_BRAND.light}}
  html[data-shell="light"] .dot{background:${SPLASH_BRAND.light}}
  html[data-shell="dark"] .name{color:${SPLASH_BRAND.dark}}
  html[data-shell="dark"] .dot{background:${SPLASH_BRAND.dark}}

  /* A window with material (data-glass) shows it at its edge, as the app document does: the splash leaves its ground
     clear instead of drawing an opaque rectangle of its own up to the window edge. What it says stands on the app's
     glass tint (the surface over the material), raised to a floor so the text and brand marks stay readable over any
     material whatever the user's tint; its lines take the full foreground, as the app's glass surfaces do. These rules
     come after the saved-appearance ones above, which they must outrank. Reduced transparency keeps the opaque
     ground the window itself then paints, and no panel. */
  html[data-glass],html[data-glass] body,html[data-glass] .wrap{background:transparent}
  html[data-glass] .panel{
    padding:20px 28px;
    border-radius:8px;background:hsl(var(--surface) / max(var(--glass-tint-alpha, 0), ${SPLASH_GLASS_TINT_FLOOR}))
  }
  html[data-glass] .logo{filter:none}
  html[data-glass] .status{color:hsl(var(--foreground))}
  /* The muted ink is solved against the theme background. Put that ground around each glyph. */
  html[data-glass] .version{
    color:hsl(var(--muted-foreground));opacity:1;
    text-shadow:1px 0 hsl(var(--background)),-1px 0 hsl(var(--background)),0 1px hsl(var(--background)),0 -1px hsl(var(--background));
  }
  @media (prefers-reduced-transparency: reduce){
    html[data-glass],html[data-glass] body,html[data-glass] .wrap{background:hsl(var(--background))}
    html[data-glass] .panel{background:transparent}
    html[data-glass] .version{text-shadow:none}
  }

  /* Reduced motion: nothing moves — the splash is simply there, and the dots hold still. */
  @media (prefers-reduced-motion: reduce){
    .wrap{animation:none;opacity:1}
    .status{transition:none}
    .dot{animation:none;opacity:.6}
  }
</style></head><body>
  <div class="wrap">
    <div class="panel" role="status" aria-live="polite">
      <svg class="logo" viewBox="${AVE_LOGO_VIEW_BOX}" fill="none" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">
        <path d="${AVE_LOGO_PATH}" fill="url(#aveSplashLogo)" />
        <defs>
          <linearGradient id="aveSplashLogo" x1="50.1574" y1="-3.85755" x2="181.301" y2="235.331" gradientUnits="userSpaceOnUse">
            <stop stop-color="#FF0000" />
            <stop offset="1" stop-color="#D900FF" />
          </linearGradient>
        </defs>
      </svg>
      <h1 class="name">Ave</h1>
      <p id="status" class="status">${escapeHtml(initialStatus)}</p>
      <div class="dots" aria-hidden="true"><span class="dot"></span><span class="dot"></span><span class="dot"></span></div>
    </div>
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
