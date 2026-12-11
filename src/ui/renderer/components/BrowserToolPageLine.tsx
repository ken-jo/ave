import { Globe } from "lucide-react";
import { useTranslation } from "../../../i18n/react.js";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import { browserAddressForDisplay } from "../../../shared/browser-address.js";
import { BROWSER_TOOL, browserToolResultHeader } from "../../../shared/browser-tools.js";
import { showBrowserTab, useBrowserControlState } from "../preview/agent-browser-bridge.js";

type ToolEntry = Extract<ChatEntry, { kind: "tool_group" }>["tools"][number];

/** Tools whose result is a page the agent now has open. */
const PAGE_TOOLS: ReadonlySet<string> = new Set([BROWSER_TOOL.tabNew, BROWSER_TOOL.navigate]);

/** The page a finished tool call left open: the tool's own tab handle and the name to show for it. */
function openedPage(tool: ToolEntry): { tabId: string; title: string } | null {
  if (!PAGE_TOOLS.has(tool.name) || tool.status !== "done" || typeof tool.result !== "string") return null;
  const header = browserToolResultHeader(tool.result);
  if (!header || typeof header.tabId !== "string") return null;
  const title = typeof header.title === "string" && header.title.trim() ? header.title
    : typeof header.url === "string" ? browserAddressForDisplay(header.url) : "";
  return { tabId: header.tabId, title };
}

/**
 * Below a turn's work: one line per page its tool calls opened, with 페이지 보기, which shows that page where it lives. The
 * agent's pages open in the background and the turn's tool rows fold away when it ends, so this stays in view as the one
 * obvious way back to what the agent was looking at. A page is listed once, under its latest name, and only while it is
 * still open in this window.
 */
export function BrowserToolPageLines({ groups }: { groups: readonly ChatEntry[] }) {
  const { t } = useTranslation();
  const control = useBrowserControlState();
  const pages = new Map<string, { rendererTabId: string; title: string }>();
  for (const entry of groups) {
    if (entry.kind !== "tool_group") continue;
    for (const tool of entry.tools) {
      const page = openedPage(tool);
      const rendererTabId = page ? control.tabs.find((tab) => tab.tabId === page.tabId)?.rendererTabId : null;
      if (!page || !rendererTabId) continue;
      pages.delete(rendererTabId);
      pages.set(rendererTabId, { rendererTabId, title: page.title });
    }
  }
  if (pages.size === 0) return null;
  return (
    <div className="min-w-0 space-y-1">
      {[...pages.values()].map(({ rendererTabId, title }) => (
        <div key={rendererTabId} className="flex min-w-0 items-center gap-2 rounded-md border px-2 py-1 text-micro">
          <Globe className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 truncate" data-testid="browser-tool-page-line">{title}</span>
          <button type="button" className="shrink-0 font-medium underline" onClick={() => showBrowserTab(rendererTabId)}>
            {t("toolGroupCard.showPage")}
          </button>
        </div>
      ))}
    </div>
  );
}
