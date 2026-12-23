import type { ArtifactShareContent } from "../../../shared/artifact-share.js";

/** The rendered Markdown inside `container`, as it stands now, without the window's own controls and classes. */
export function renderedMarkdownContent(container: HTMLElement | null): ArtifactShareContent | null {
  const rendered = container?.querySelector<HTMLElement>(".markdown-body");
  if (!rendered) return null;
  const copy = rendered.cloneNode(true) as HTMLElement;
  // A diagram is drawn in a frame of its own; a shared page carries the drawing itself.
  for (const frame of copy.querySelectorAll("iframe")) {
    const drawing = new DOMParser().parseFromString(frame.getAttribute("srcdoc") ?? "", "text/html").querySelector("svg");
    if (drawing) frame.replaceWith(drawing);
    else frame.remove();
  }
  for (const control of copy.querySelectorAll("button")) control.remove();
  for (const element of copy.querySelectorAll("[data-testid]")) element.removeAttribute("data-testid");
  return { kind: "markdown", html: copy.innerHTML };
}
