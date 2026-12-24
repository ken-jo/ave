import { useContext, useEffect, useMemo, useState } from "react";
import { useTranslation } from "../../../i18n/react.js";
import { getApi } from "../api-client.js";
import { NotificationHistoryContext, useBannerNotice } from "../context/NotificationHistoryContext.js";
import type { NoticeInput } from "../notification-history.js";
import type { PluginCardSummary } from "../types.js";

const ALLOWED_EVENT = "ave:background-work:allowed";

/** Tells the inbox that a person allowed an extension's background work here, so its entry goes at once. */
export function announceBackgroundWorkAllowed(): void {
  window.dispatchEvent(new Event(ALLOWED_EVENT));
}

interface PendingWork {
  pluginId: string;
  name: string;
  /** No pinned source: nothing can allow it, so the entry asks for a reinstall. */
  unpinned: boolean;
  /** The rest of its work is allowed; only what an update added is open. */
  onlyNew: boolean;
}

function PendingWorkNotice({ pluginId, name, unpinned, onlyNew, onOpenPluginSettings }: PendingWork & { onOpenPluginSettings: (pluginId: string) => void }) {
  const { t } = useTranslation();
  const history = useContext(NotificationHistoryContext);
  const id = `background-work:${pluginId}`;
  const notice = useMemo<NoticeInput>(() => ({
    severity: "warning",
    message: t(unpinned ? "backgroundWork.noticeUnpinned" : onlyNew ? "backgroundWork.noticePendingNew" : "backgroundWork.noticePending", { name }),
    actions: [{ key: "open", label: t("backgroundWork.openSettings"), run: () => onOpenPluginSettings(pluginId) }],
  }), [name, onOpenPluginSettings, onlyNew, pluginId, t, unpinned]);
  useBannerNotice(id, notice);
  // Allowed, turned off or uninstalled: nothing is left to say, so the entry goes instead of staying as history.
  useEffect(() => () => history?.clear(id), [history, id]);
  return null;
}

/** Keeps one inbox entry for each running extension whose background work nobody has allowed. It asks for nothing over the page. */
export function BackgroundWorkNotices({ cards, onOpenPluginSettings }: {
  cards: readonly PluginCardSummary[];
  onOpenPluginSettings: (pluginId: string) => void;
}) {
  const [pending, setPending] = useState<readonly PendingWork[]>([]);
  const [allowed, setAllowed] = useState(0);
  useEffect(() => {
    const reread = () => setAllowed((count) => count + 1);
    window.addEventListener(ALLOWED_EVENT, reread);
    return () => window.removeEventListener(ALLOWED_EVENT, reread);
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: each Allow in this window reads the list again.
  useEffect(() => {
    let current = true;
    void Promise.all(cards.filter((card) => card.active === true).map(async (card): Promise<PendingWork[]> => {
      // The host refuses unallowed work whatever this list says, so a failed read only leaves the entry out.
      const result = await Promise.resolve().then(() => getApi().getPluginBackgroundEffects(card.id)).catch(() => null);
      return result?.ok && result.declared && !result.approved ? [{ pluginId: card.id, name: result.name, unpinned: result.reviewSha256 === null, onlyNew: result.allowedWork !== null }] : [];
    })).then((found) => { if (current) setPending(found.flat()); });
    return () => { current = false; };
  }, [allowed, cards]);
  return <>{pending.map((work) => <PendingWorkNotice key={work.pluginId} {...work} onOpenPluginSettings={onOpenPluginSettings} />)}</>;
}
