import type { ComponentProps } from "react";
import { ToolGroupCard } from "../../ui/renderer/components/ToolGroupCard.js";
import { WorkGroup } from "../../ui/renderer/components/WorkGroup.js";
import { childControl, useTranscriptView } from "../../ui/renderer/state/transcript-view.js";

// Isolated controls get the same view for the lifetime of their test mount.
export function ToolGroupWithView(props: Omit<ComponentProps<typeof ToolGroupCard>, "control">) {
  const view = useTranscriptView({ tile: "tile", scope: "main", lineage: props.sessionId ?? "s" });
  return <ToolGroupCard {...props} control={childControl(view, "turn", "tools", 0, props.group)} />;
}

export function WorkGroupWithView(props: Omit<ComponentProps<typeof WorkGroup>, "control">) {
  const view = useTranscriptView({ tile: "tile", scope: "main", lineage: "s" });
  return <WorkGroup {...props} control={childControl(view, "turn", "work", 0)} />;
}
