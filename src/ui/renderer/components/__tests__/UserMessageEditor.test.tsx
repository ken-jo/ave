// @vitest-environment jsdom
import "../../../../../test/renderer/setup.ts";
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { messageTarget, TranscriptView } from "../../state/transcript-view.js";
import { UserMessageEditor } from "../UserMessageEditor.js";

function renderEditor() {
  const view = new TranscriptView(document, { tile: "tile", scope: "main", lineage: "s" });
  const initialText = "포털 세션 유지 시간 확인할 수 있나?";
  view.edit({ target: messageTarget([], { kind: "user", text: initialText }), key: "prompt", text: initialText, focus: false });
  const onCancel = vi.fn();
  const onSave = vi.fn();
  const { container } = render(
    <UserMessageEditor
      control={{ view, key: "prompt" }}
      initialText={initialText}
      onCancel={onCancel}
      onSave={onSave}
      busy={false}
    />,
  );
  return { container, onCancel, onSave };
}

describe("UserMessageEditor frame", () => {
  // The bubble owns the input frame; remove nested textarea border and focus-ring chrome.
  it("draws exactly one frame — the bubble, not a box inside a box", () => {
    const { container } = renderEditor();
    const bubble = container.firstElementChild as HTMLElement;
    const textarea = screen.getByRole("textbox");

    // The bubble is a shadow-only plate (owner card 2026-12-07, option A): the plane's edge, no drawn outline.
    expect(bubble.className).toContain("shadow-(--depth-plane)");
    expect(bubble.className).not.toMatch(/(?:^|\s)border(?:-|\s|$)/);

    // The inner control contributes no border WIDTH (tailwind-merge keeps the inert `border-input` colour, which paints
    // nothing at zero width) and no second focus ring.
    expect(textarea.className).toContain("border-0");
    expect(textarea.className).not.toMatch(/(?:^|\s)border(?:\s|$)/);
    expect(textarea.className).toContain("focus-visible:outline-none");
    expect(textarea.className).toContain("bg-transparent");
  });

  it("moves the focus affordance to the bubble so focus is still visible", () => {
    const { container } = renderEditor();
    const bubble = container.firstElementChild as HTMLElement;
    // The 2px foreground outline, the one focus look; no ring and no edge colour change.
    expect(bubble.className).toContain("focus-within:outline-2");
    expect(bubble.className).toContain("focus-within:outline-ring");
    expect(bubble.className).not.toMatch(/ring-|focus-within:border/);
  });
});
