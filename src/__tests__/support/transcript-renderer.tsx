import type { ComponentProps } from "react";
import { ReasoningCard, TranscriptRenderer } from "../../ui/renderer/components/TranscriptRenderer.js";
import { childControl, useTranscriptView } from "../../ui/renderer/state/transcript-view.js";

export function TranscriptWithView(props: Omit<ComponentProps<typeof TranscriptRenderer>, "view">) {
  const view = useTranscriptView({ tile: "tile", scope: "main", lineage: props.currentSessionId });
  return <TranscriptRenderer {...props} view={view} />;
}

export function ReasoningWithView(props: Omit<ComponentProps<typeof ReasoningCard>, "control">) {
  const view = useTranscriptView({ tile: "tile", scope: "main", lineage: "s" });
  return <ReasoningCard {...props} control={childControl(view, "turn", "reasoning", 0, props.entry)} />;
}
