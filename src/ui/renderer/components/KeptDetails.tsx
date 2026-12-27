import type { ComponentProps } from "react";
import { type TranscriptView, useFold } from "../state/transcript-view.js";

/** Native details whose open state stays with the view while its row is out of the page. */
export function KeptDetails({ view, foldKey, ...props }: Omit<ComponentProps<"details">, "open" | "onToggle"> & {
  view?: TranscriptView; foldKey: string;
}) {
  const [open, setOpen] = useFold(view, foldKey, false);
  return <details {...props} open={open} onToggle={(event) => setOpen(event.currentTarget.open)} />;
}
