import type { ArtifactShareContent } from "../../../shared/artifact-share.js";

/** The rendered Markdown inside `container`, as it stands now, without the window's own controls and classes. */
export function renderedMarkdownContent(container: HTMLElement | null): ArtifactShareContent | null {
  const rendered = container?.querySelector<HTMLElement>(".markdown-body");
  if (!rendered) return null;
  const copy = rendered.cloneNode(true) as HTMLElement;
  // A diagram is drawn in a frame of its own; a shared page carries the drawing itself.
  const drawings: string[] = [];
  for (const frame of copy.querySelectorAll("iframe")) {
    const place = drawings.push(/<svg[\s>][\s\S]*<\/svg>/u.exec(frame.getAttribute("srcdoc") ?? "")?.[0] ?? "") - 1;
    frame.replaceWith(document.createComment(`drawing-${place}`));
  }
  for (const control of copy.querySelectorAll("button")) control.remove();
  // The visitor's frame opens no other page: a followed link would only blank it. Links within the page stay.
  for (const link of copy.querySelectorAll("a[href]:not([href^='#'])")) link.removeAttribute("href");
  for (const element of copy.querySelectorAll("[data-testid]")) element.removeAttribute("data-testid");
  return { kind: "markdown", html: copy.innerHTML.replace(/<!--drawing-(\d+)-->/gu, (_mark, place: string) => drawings[Number(place)] ?? "") };
}
