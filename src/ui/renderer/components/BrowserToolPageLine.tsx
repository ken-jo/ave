import { Globe } from "lucide-react";
import { useTranslation } from "../../../i18n/react.js";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import { browserAddressForDisplay } from "../../../shared/browser-address.js";
import { BROWSER_TOOL, browserToolResultHeader } from "../../../shared/browser-tools.js";
import { showBrowserTab, useBrowserControlState } from "../preview/agent-browser-bridge.js";

type ToolEntry = Extract<ChatEntry, { kind: "tool_group" }>["tools"][number];

/** Tools whose result is a page the agent now has open. */
const PAGE_TOOLS: ReadonlySet<string> = new Set([BROWSER_TOOL.tabNew, BROWSER_TOOL.navigate]);

/** The page a finished tool call left open: the tool's own tab handle, the address it reported and the name to show. */
function openedPage(tool: ToolEntry): { tabId: string; url: string; title: string } | null {
  if (!PAGE_TOOLS.has(tool.name) || tool.status !== "done" || typeof tool.result !== "string") return null;
  const header = browserToolResultHeader(tool.result);
  if (!header || typeof header.tabId !== "string" || typeof header.url !== "string") return null;
  const title = typeof header.title === "string" && header.title.trim() ? header.title : browserAddressForDisplay(header.url);
  return { tabId: header.tabId, url: header.url, title };
}

/**
 * Below a turn's work: one line per page its tool calls opened, with 페이지 보기, which shows that page where it lives. The
 * agent's pages open in the background and the turn's tool rows fold away when it ends, so this stays in view as the one
 * obvious way back to what the agent was looking at. A page is listed once, under its latest name.
 *
 * Tab handles (`tab-N`) restart at tab-1 on every app start, so a handle alone can name another conversation's page. The
 * action is offered only while a tab with that handle is still owned by this conversation and still at the address the
 * call reported; otherwise the line keeps naming the page, without the action.
 */
export function BrowserToolPageLines({ groups, sessionId }: { groups: readonly ChatEntry[]; sessionId: string }) {
  const { t } = useTranslation();
  const control = useBrowserControlState();
  const pages = new Map<string, { key: string; rendererTabId: string | null; title: string }>();
  for (const entry of groups) {
    if (entry.kind !== "tool_group") continue;
    for (const tool of entry.tools) {
      const page = openedPage(tool);
      if (!page) continue;
      const live = control.tabs.find((tab) => tab.tabId === page.tabId && tab.owner?.sessionId === sessionId && tab.url === page.url);
      pages.delete(page.tabId);
      pages.set(page.tabId, { key: page.tabId, rendererTabId: live?.rendererTabId ?? null, title: page.title });
    }
  }
  if (pages.size === 0) return null;
  return (
    <div className="min-w-0 space-y-1">
      {[...pages.values()].map(({ key, rendererTabId, title }) => (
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
