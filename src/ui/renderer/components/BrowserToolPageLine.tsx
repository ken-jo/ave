import { Globe } from "lucide-react";
import { useTranslation } from "../../../i18n/react.js";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import { browserAddressForDisplay } from "../../../shared/browser-address.js";
import { BROWSER_TOOL, browserToolResultHeader } from "../../../shared/browser-tools.js";
import { showBrowserTab, useBrowserControlState } from "../preview/agent-browser-bridge.js";

type ToolEntry = Extract<ChatEntry, { kind: "tool_group" }>["tools"][number];

/** Tools whose result is a page the agent now has open: only these create a line. */
const PAGE_TOOLS: ReadonlySet<string> = new Set([BROWSER_TOOL.tabNew, BROWSER_TOOL.navigate]);
const BROWSER_TOOLS: ReadonlySet<string> = new Set(Object.values(BROWSER_TOOL));

/** Avoid a subscribed page row for every unrelated tool group in restored history. */
export function canOpenBrowserPage(entry: ChatEntry): boolean {
  return entry.kind === "tool_group" && entry.tools.some(tool =>
    tool.status === "done" && (PAGE_TOOLS.has(tool.name) || tool.name === BROWSER_TOOL.execute));
}

/**
 * The page a finished browser tool call reported: the tool's own tab handle, the address it is at and the name to show.
 * A browser_execute script reports the page it last touched, and `opened` when the script opened or navigated it.
 */
function reportedPage(tool: ToolEntry): { tabId: string; url: string; title: string | null; opens: boolean; startsNew: boolean } | null {
  if (!BROWSER_TOOLS.has(tool.name) || tool.status !== "done" || typeof tool.result !== "string") return null;
  const header = browserToolResultHeader(tool.result);
  if (!header || typeof header.tabId !== "string" || typeof header.url !== "string") return null;
  const opens = PAGE_TOOLS.has(tool.name) || (tool.name === BROWSER_TOOL.execute && header.opened === true);
  return { tabId: header.tabId, url: header.url, title: typeof header.title === "string" && header.title.trim() ? header.title : null,
    opens, startsNew: tool.name === BROWSER_TOOL.tabNew };
}

/**
 * Where each page the agent opened is now, for calls made in this window's run: for each opening call (by tool use id),
 * the address the latest browser call on that page reported, so a later turn's click or navigation moves an earlier
 * turn's page too. `browser_tab_new` starts a new page under its handle.
 *
 * Tab handles restart at tab-1 with each app start, and a restored page can get a handle an earlier run used, so a call
 * is chained only when it belongs to this window's run (`runStartedAt`; the app's run is at least as old). A call takes
 * its run verdict from the latest dated user or assistant message before it: at or after `runStartedAt` is this run.
 * Undated messages (a staged turn) leave the previous verdict in place, and calls before any dated message are not this
 * run's. A call left out follows its page only within its own turn.
 */
export function browserPageTrail(entries: readonly ChatEntry[], runStartedAt: number): ReadonlyMap<string, string> {
  const trail = new Map<string, string>();
  const openersByTab = new Map<string, string[]>();
  let inThisRun = false;
  for (const entry of entries) {
    if ((entry.kind === "user" || entry.kind === "assistant") && typeof entry.createdAt === "number") inThisRun = entry.createdAt >= runStartedAt;
    if (entry.kind !== "tool_group" || !inThisRun) continue;
    for (const tool of entry.tools) {
      const page = reportedPage(tool);
      if (!page) continue;
      if (page.startsNew) openersByTab.set(page.tabId, [tool.toolUseId]);
      else if (page.opens) openersByTab.set(page.tabId, [...(openersByTab.get(page.tabId) ?? []), tool.toolUseId]);
      for (const opener of openersByTab.get(page.tabId) ?? []) trail.set(opener, page.url);
    }
  }
  return trail;
}

/**
 * Below a turn's work: one line per page its tool calls opened, with 페이지 보기, which shows that page where it lives. The
 * agent's pages open in the background and the turn's tool rows fold away when it ends, so this stays in view as the one
 * obvious way back to what the agent was looking at. A page is listed once, under its latest name.
 *
 * Tab handles (`tab-N`) restart at tab-1 on every app start, so a handle alone can name another conversation's page. The
 * action is offered only while a tab with that handle is still owned by this conversation and still at the address the
 * `trail` says the page is at now (a later click or navigation in this run counts; see browserPageTrail), else at the
 * address this turn's calls last reported; otherwise the line keeps naming the page, without the action.
 */
export function BrowserToolPageLines({ groups, sessionId, trail }: { groups: readonly ChatEntry[]; sessionId: string; trail: ReadonlyMap<string, string> }) {
  const { t } = useTranslation();
  const control = useBrowserControlState();
  const reported = new Map<string, { opener: string; url: string; title: string }>();
  for (const entry of groups) {
    if (entry.kind !== "tool_group") continue;
    for (const tool of entry.tools) {
      const page = reportedPage(tool);
      if (!page) continue;
      if (page.opens) {
        reported.delete(page.tabId);
        reported.set(page.tabId, { opener: tool.toolUseId, url: page.url, title: page.title ?? browserAddressForDisplay(page.url) });
      } else {
        // A click or another action inside an opened page reports where it is now, and may rename it.
        const listed = reported.get(page.tabId);
        if (listed) reported.set(page.tabId, { ...listed, url: page.url, title: page.title ?? listed.title });
      }
    }
  }
  if (reported.size === 0) return null;
  const pages = [...reported].map(([tabId, page]) => {
    // Later turns of this run may have moved the page on; the trail knows. Otherwise where this turn left it.
    const url = trail.get(page.opener) ?? page.url;
    const live = control.tabs.find((tab) => tab.tabId === tabId && tab.owner?.sessionId === sessionId && tab.url === url);
    return { key: tabId, rendererTabId: live?.rendererTabId ?? null, title: page.title };
  });
  return (
    <div className="min-w-0 space-y-1">
      {pages.map(({ key, rendererTabId, title }) => (
        <div key={key} className="flex min-w-0 items-center gap-2 rounded-md border px-2 py-1 text-micro">
          <Globe className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 truncate" data-testid="browser-tool-page-line">{title}</span>
          {rendererTabId === null ? null : (
            <button type="button" className="shrink-0 font-medium underline" onClick={() => showBrowserTab(rendererTabId)}>
              {t("toolGroupCard.showPage")}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
