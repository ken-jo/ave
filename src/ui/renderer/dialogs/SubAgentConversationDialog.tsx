import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft } from "lucide-react";
import { Button } from "../../../components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../../../components/ui/dialog.js";
import { useTranslation } from "../../../i18n/react.js";
import type { SessionListRow } from "../../../shared/session-lookup.js";
import { SubAgentTranscriptDetail } from "../components/ChatSidePanel.js";
import { HtmlPageView } from "../components/HtmlPageView.js";
import { PageOpenerContext, useOwnPage } from "../preview/open-page.js";
import type { SubAgentSpawn } from "../subagents/types.js";
import type { AveApi } from "../types.js";

/** The existing read-only child transcript, reachable even after its parent leaves the list. */
export function SubAgentConversationDialog({ api, session, onClose }: {
  api: AveApi;
  session: SessionListRow;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  // The dialog itself scrolls, and the page in its place is shorter than the transcript.
  const content = useRef<HTMLDivElement | null>(null);
  const place = useRef(0);
  const { page, opener, close } = useOwnPage(() => { place.current = content.current?.scrollTop ?? 0; });
  useLayoutEffect(() => { if (!page && content.current) content.current.scrollTop = place.current; }, [page]);
  const [spawn, setSpawn] = useState<SubAgentSpawn>(() => ({
    spawnId: session.id, childSessionId: session.id, parentSessionId: session.originSessionId,
    title: session.title, status: "done", entries: [], toolCallCount: 0,
  }));
  useEffect(() => api.onAgentSpawnEvent?.((event) => {
    if (event.childSessionId !== session.id || event.parentSessionId !== session.originSessionId) return;
    setSpawn((current) => ({
      ...current,
      status: event.status ?? (event.type === "error" ? "error" : event.type === "done" ? "done" : "running"),
      entries: event.entries ?? current.entries,
      toolCallCount: event.toolCallCount ?? current.toolCallCount,
    }));
  }), [api, session.id, session.originSessionId]);
  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
    <DialogContent ref={content} size="xl" data-testid="subagent-conversation-dialog">
      <DialogHeader>
        <DialogTitle>{session.title}</DialogTitle>
        <DialogDescription>{t("sidebar.subAgentConversation")}</DialogDescription>
      </DialogHeader>
      {/* The dialog covers every panel, so a page of the transcript is shown in its place. */}
      <div className={page ? "hidden" : undefined}>
        <PageOpenerContext.Provider value={opener}>
          <SubAgentTranscriptDetail api={api} visible transcriptScope="sidebar" parentSessionId={session.originSessionId} sideChatSessionId={null} spawn={{ ...spawn, status: session.attention ? "waiting" : session.running ? "running" : spawn.status }} />
        </PageOpenerContext.Provider>
      </div>
      {page ? <div className="flex h-[70dvh] min-h-0 flex-col gap-2">
        <Button type="button" size="sm" variant="ghost" className="self-start" autoFocus onClick={close} data-testid="subagent-page-back">
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />{t("mainPanels.back")}
        </Button>
        <div className="min-h-0 flex-1 overflow-hidden rounded border"><HtmlPageView target={page} /></div>
      </div> : null}
    </DialogContent>
  </Dialog>;
}
