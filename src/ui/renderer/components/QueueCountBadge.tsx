import { Pause } from "lucide-react";
import { Badge } from "../../../components/ui/badge.js";
import { useTranslation } from "../../../i18n/react.js";
import type { SidebarQueueCount } from "../hooks/use-sidebar-queue-counts.js";

export function QueueCountBadge({ queue, testId }: { queue?: SidebarQueueCount; testId: string }) {
  const { t } = useTranslation();
  if (!queue || queue.count === 0) return null;
  return (
    <Badge
      variant={queue.paused ? "warning" : "outline"}
      className={`shrink-0 gap-0.5 px-1.5 py-0 text-tiny leading-4 tabular-nums ${queue.paused ? "" : "border-ui-line"}`}
      role="img"
      aria-label={t(queue.paused ? "sidebar.pausedQueueCount" : "sidebar.queueCount", { count: queue.count })}
      data-testid={testId}
    >
      {/* Paused and running differ by more than the border colour: the paused badge carries the pause mark. */}
      {queue.paused && <Pause className="size-2.5 fill-current" aria-hidden="true" data-testid={`${testId}-paused-icon`} />}
      {queue.count}
    </Badge>
  );
}
