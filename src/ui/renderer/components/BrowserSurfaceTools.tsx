import { useEffect, useId, useState } from "react";
import { PanelsTopLeft } from "lucide-react";
import type { AveApi } from "../types.js";
import { useTranslation } from "../../../i18n/react.js";
import { Button } from "../../../components/ui/button.js";
import { BrowserWorkspacePanel } from "./BrowserWorkspacePanel.js";
import { BrowserControlHeader } from "./BrowserControlHeader.js";
import { BrowserCaptureControls } from "./browser-capture-controls.js";
import { guideAnchor, guideDock } from "../onboarding/surface-guides.js";

/** Persistent tab controls share one toolbar; the library body mounts only while open. */
export function BrowserSurfaceTools({ api, tabId, onOpenUrl, composerGroupId, paneChatGroupId, visible = true, agentOpened = false }: {
  api: AveApi;
  tabId: string;
  onOpenUrl: (url: string) => void;
  composerGroupId?: string | undefined;
  paneChatGroupId?: string | undefined;
  visible?: boolean;
  /** An agent opened this tab: it may be the agent's before the host lists its owner. */
  agentOpened?: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  // The find key pressed in this tab's page opens these tools and puts the caret in the find field.
  const [findFocus, setFindFocus] = useState(0);
  const workspaceApi = api.browserWorkspace;
  useEffect(() => workspaceApi?.onPageShortcut((shortcut) => {
    if (shortcut.tabId !== tabId || shortcut.action !== "find") return;
    setOpen(true);
    setFindFocus((count) => count + 1);
  }), [workspaceApi, tabId]);
  return <div className="shrink-0 border-b" data-native-page-chrome="background">
    <div className="flex h-7 min-w-0 items-center gap-1" data-testid="browser-control-toolbar" {...guideAnchor("browser-tools")}>
    {api.browserWorkspace && api.browserTabs ? <Button type="button" variant="ghost" size="sm" className="h-7 shrink-0 gap-1 px-2 text-micro"
      onClick={() => setOpen((shown) => !shown)} aria-expanded={open} aria-controls={panelId}
      data-testid="browser-workspace-toggle">
      <PanelsTopLeft className="h-3.5 w-3.5" aria-hidden="true" />{t("agentBrowser.workspace")}
    </Button> : null}
    {api.browserWorkspace?.capture ? <BrowserCaptureControls key={tabId} api={api.browserWorkspace} tabId={tabId}
      composerGroupId={composerGroupId} paneChatGroupId={paneChatGroupId} visible={visible} /> : null}
    <BrowserControlHeader api={api} tabId={tabId} />
    </div>
    {/* The Browser guide is laid out here, between the tools and the Library, so the page below gives up its height. */}
    <div className="px-2 pb-2 empty:hidden" data-tab-id={tabId} data-agent-opened={agentOpened || undefined} {...guideDock("browser")} />
    {open && api.browserWorkspace && api.browserTabs ? <div id={panelId} className="max-h-80 overflow-auto">
      <BrowserWorkspacePanel api={api.browserWorkspace} browserTabs={api.browserTabs}
        activeTabId={tabId} visible onOpenUrl={onOpenUrl} findFocus={findFocus} />
    </div> : null}
  </div>;
}
