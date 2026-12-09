import { Badge } from "../../../components/ui/badge.js";
import { useTranslation } from "../../../i18n/react.js";
import type { SidebarQueueCount } from "../hooks/use-sidebar-queue-counts.js";

export function QueueCountBadge({ queue, testId }: { queue?: SidebarQueueCount; testId: string }) {
  const { t } = useTranslation();
  if (!queue || queue.count === 0) return null;
  return (
    <Badge
      variant={queue.paused ? "warning" : "outline"}
      className={`shrink-0 px-1.5 py-0 text-tiny leading-4 tabular-nums ${queue.paused ? "" : "border-ui-line"}`}
      role="img"
      aria-label={t(queue.paused ? "sidebar.pausedQueueCount" : "sidebar.queueCount", { count: queue.count })}
      data-testid={testId}
    >
      {queue.count}
    </Badge>
  );
}
