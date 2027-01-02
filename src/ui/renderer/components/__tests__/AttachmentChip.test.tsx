// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { describe, it, expect, vi } from "vitest";
import { render, fireEvent, screen, within } from "@testing-library/react";
import {
  AttachmentChip,
  AttachmentChipCollapsed,
  AttachmentOverlay,
  PASTE_PREVIEW_MAX_CHARS,
} from "../AttachmentChip.js";
import { getLocale, setLocale, t } from "../../../../i18n/runtime.js";
import type {
  Attachment,
  ImageAttachment,
  FileAttachment,
  PasteAttachment,
} from "../../types/attachments.js";

const img1: ImageAttachment = {
  id: "i1",
  n: 1,
  kind: "image",
  path: "/tmp/clipboard-005935.png",
  mimeType: "image/png",
  width: 1280,
  height: 720,
  bytes: 234_000,
  dataUrl: "data:image/png;base64,xxx",
};
const file2: FileAttachment = {
  id: "f2",
  n: 2,
  kind: "file",
  path: "/Users/example/Desktop/budget-2026.pdf",
  name: "budget-2026.pdf",
  ext: "pdf",
  bytes: 1_200_000,
};
const paste3: PasteAttachment = {
  id: "p3",
  n: 3,
  kind: "paste",
  text: "long text here..." + "\n".repeat(12),
  lines: 12,
  chars: 487,
};

describe("AttachmentChip (single)", () => {
  it("renders removable path references as inline chips without exposing an absolute workspace path", () => {
    const onRemove = vi.fn();
    render(<AttachmentChip attachment={{ ...file2, reference: true }} total={1} onRemove={onRemove} />);
    expect(screen.getByTestId("chip-count-badge").textContent).toBe("@budget-2026.pdf");
    expect(screen.getByTestId("attachment-chip").textContent).not.toContain("/Users/");
    fireEvent.click(screen.getByRole("button", { name: /Remove reference budget-2026.pdf|참조 제거 budget-2026.pdf/ }));
    expect(onRemove).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("attachment-overlay")).toBeNull();
  });
  it("shows the relative location and source turn without enabling external open", () => {
    const reference: FileAttachment = { ...file2, path: "src/app.ts", name: "app.ts", reference: true,
      location: { startLine: 3, endLine: 5, turnId: "turn-1" } };
    const onOpenExternal = vi.fn();
    render(<AttachmentChip attachment={reference} total={1} onOpenExternal={onOpenExternal} />);
    const chip = screen.getByTestId("attachment-chip");
    expect(screen.getByTestId("chip-count-badge").textContent).toContain("src/app.ts:3-5");
    expect(chip.title).toContain("turn-1");
    fireEvent.click(chip);
    expect(screen.getByTestId("attachment-overlay").textContent).toContain("src/app.ts:3-5");
    expect(screen.queryByRole("button", { name: /↗/ })).toBeNull();
    expect(onOpenExternal).not.toHaveBeenCalled();
  });
  it("renders a single image chip with N/MAX badge", () => {
    render(<AttachmentChip attachment={img1} total={1} />);
    expect(screen.getByTestId("attachment-chip")).toBeTruthy();
    const badge = screen.getByTestId("chip-count-badge");
    expect(badge.textContent).toContain("#1");
    expect(badge.textContent).toContain("1/5");
  });

  it("uses warn class at total=4", () => {
    render(<AttachmentChip attachment={img1} total={4} />);
    const badge = screen.getByTestId("chip-count-badge");
    expect(badge.className).toMatch(/ave-mark-warning/);
  });

  it("uses full class at total=5", () => {
    render(<AttachmentChip attachment={img1} total={5} />);
    const badge = screen.getByTestId("chip-count-badge");
    expect(badge.className).toMatch(/destructive/);
  });

  it("renders file chip with collapsed name label", () => {
    render(<AttachmentChip attachment={file2} total={1} />);
    const badge = screen.getByTestId("chip-count-badge");
    expect(badge.textContent).toMatch(/budge|budg…/);
  });

  it("renders paste chip with line count label", () => {
    render(<AttachmentChip attachment={paste3} total={1} />);
    const badge = screen.getByTestId("chip-count-badge");
    expect(badge.textContent).toContain(t("attachmentChip.pasteLines", { count: 12 }));
  });
});

describe("AttachmentChipCollapsed", () => {
  it("renders the stacked trigger with N/MAX", () => {
    const list: Attachment[] = [img1, file2];
    render(<AttachmentChipCollapsed attachments={list} slotsUsed={list.length} />);
    expect(screen.getByTestId("attachment-chip-collapsed")).toBeTruthy();
    const badge = screen.getByTestId("chip-count-badge");
    expect(badge.textContent).toContain("2/5");
  });

  it("opens the overlay when the trigger is clicked", () => {
    const list: Attachment[] = [img1, file2, paste3];
    render(<AttachmentChipCollapsed attachments={list} slotsUsed={list.length} />);
    fireEvent.click(screen.getByTestId("attachment-chip-collapsed"));
    expect(screen.getByTestId("attachment-overlay")).toBeTruthy();
    const items = screen.getAllByTestId("overlay-item");
    expect(items.length).toBe(3);
  });

  it("marks the badge as full at MAX", () => {
    const list: Attachment[] = [img1, img1, img1, img1, img1];
    render(<AttachmentChipCollapsed attachments={list} slotsUsed={list.length} />);
    const badge = screen.getByTestId("chip-count-badge");
    expect(badge.className).toMatch(/destructive/);
    expect(badge.textContent).toContain("5/5");
  });

  it("renders the stack with layer count matching attachments.length", () => {
    for (const count of [2, 3, 4, 5] as const) {
      const list: Attachment[] = Array.from({ length: count }, (_, i) => ({
        ...img1,
        id: `i${i}`,
        n: i + 1,
      }));
      const { unmount } = render(<AttachmentChipCollapsed attachments={list} slotsUsed={list.length} />);
      const stack = screen.getByTestId("chip-stack");
      expect(stack.getAttribute("data-layers")).toBe(String(count));
      unmount();
    }
  });
});

describe("AttachmentChip — single, clickable", () => {
  it("shows the full original text of a pasted-text chip when opened", () => {
    const original = `first line\n${"middle ".repeat(200)}\nlast line with <tags> & $1`;
    const paste: PasteAttachment = { ...paste3, text: original, lines: 3, chars: original.length };
    render(<AttachmentChip attachment={paste} total={1} />);
    expect(screen.queryByTestId("overlay-paste-text")).toBeNull();
    fireEvent.click(screen.getByTestId("attachment-chip"));
    const shown = screen.getByTestId("overlay-paste-text");
    expect(shown.textContent).toBe(original);
    expect(shown.tagName).toBe("PRE");
  });

  it("stops a very long paste's view at the cap and says how much it left out", () => {
    const huge = "z".repeat(PASTE_PREVIEW_MAX_CHARS + 1234);
    render(<AttachmentChip attachment={{ ...paste3, text: huge, chars: huge.length }} total={1} />);
    fireEvent.click(screen.getByTestId("attachment-chip"));
    expect(screen.getByTestId("overlay-paste-text").textContent).toHaveLength(PASTE_PREVIEW_MAX_CHARS);
    expect(screen.getByTestId("overlay-paste-more").textContent).toContain("1234");
  });

  it("shows no text block for attachments that are not pasted text", () => {
    render(<AttachmentChipCollapsed attachments={[img1, file2]} slotsUsed={2} />);
    fireEvent.click(screen.getByTestId("attachment-chip-collapsed"));
    expect(screen.queryByTestId("overlay-paste-text")).toBeNull();
  });

  it("opens overlay on click and lists the single attachment", () => {
    render(<AttachmentChip attachment={img1} total={1} />);
    expect(screen.getByTestId("attachment-chip")).toBeTruthy();
    fireEvent.click(screen.getByTestId("attachment-chip"));
    expect(screen.getByTestId("attachment-overlay")).toBeTruthy();
    const items = screen.getAllByTestId("overlay-item");
    expect(items.length).toBe(1);
    expect(screen.getByText(t("attachmentChip.imageLabel", { n: 1 }))).toBeTruthy();
  });

  it("forwards onOpenExternal from the overlay's open button", () => {
    const onOpenExternal = vi.fn(async () => ({ ok: true }));
    render(
      <AttachmentChip
        attachment={file2}
        total={1}
        onOpenExternal={onOpenExternal}
      />,
    );
    fireEvent.click(screen.getByTestId("attachment-chip"));
    fireEvent.click(screen.getByTitle("기본 앱으로 열기"));
    expect(onOpenExternal).toHaveBeenCalledWith(file2.path);
  });
});

describe("AttachmentOverlay", () => {
  it("lists each attachment with its N label and collapsed path", () => {
    const list: Attachment[] = [img1, file2, paste3];
    render(<AttachmentOverlay attachments={list} />);
    expect(screen.getByText(t("attachmentChip.imageLabel", { n: 1 }))).toBeTruthy();
    expect(screen.getByText(t("attachmentChip.fileLabel", { n: 2 }))).toBeTruthy();
    expect(screen.getByText(t("attachmentChip.pasteLabel", { n: 3 }))).toBeTruthy();
  });

  it("invokes onOpenExternal callback for non-paste items", () => {
    const onOpenExternal = vi.fn(async () => ({ ok: true }));
    const list: Attachment[] = [img1, file2, paste3];
    render(
      <AttachmentOverlay attachments={list} onOpenExternal={onOpenExternal} />,
    );
    const buttons = screen.getAllByTitle("기본 앱으로 열기");
    expect(buttons.length).toBe(2);
    fireEvent.click(buttons[0]);
    expect(onOpenExternal).toHaveBeenCalledWith(img1.path);
  });

  it("offers no open-external action for an @file mention reference", () => {
    const mention: FileAttachment = { ...file2, id: "m4", n: 4, reference: true };
    render(<AttachmentOverlay attachments={[mention]} onOpenExternal={async () => ({ ok: true })} />);
    expect(screen.queryAllByTitle("기본 앱으로 열기").length).toBe(0);
  });

  it("does not render open-external button for paste attachments", () => {
    const list: Attachment[] = [paste3];
    render(
      <AttachmentOverlay attachments={list} onOpenExternal={async () => ({ ok: true })} />,
    );
    expect(screen.queryAllByTitle("기본 앱으로 열기").length).toBe(0);
  });

  it("offers no open action for a type the default app is not given", () => {
    const script: FileAttachment = { ...file2, id: "s5", n: 5, path: "/Users/example/build.js", name: "build.js", ext: "js" };
    const page: FileAttachment = { ...file2, id: "s6", n: 6, path: "/Users/example/chart.svg", name: "chart.svg", ext: "svg" };
    render(<AttachmentOverlay attachments={[script, page, file2]} onOpenExternal={async () => ({ ok: true })} />);
    expect(screen.getAllByTitle("기본 앱으로 열기")).toHaveLength(1);
  });

  it("says why the host refused an open", async () => {
    const onOpenExternal = vi.fn(async () => ({ ok: false, error: "executable" }));
    render(<AttachmentOverlay attachments={[file2]} onOpenExternal={onOpenExternal} />);
    fireEvent.click(screen.getByTitle("기본 앱으로 열기"));
    expect((await screen.findByTestId("overlay-open-error")).textContent).toBe("실행 권한이 있는 파일은 여기서 열지 않습니다 — Finder에서 여세요.");
  });

  it("renders empty list cleanly with header count = 0", () => {
    render(<AttachmentOverlay attachments={[]} />);
    const body = screen.getByTestId("attachment-overlay-body");
    expect(within(body).getByText("첨부 0개")).toBeTruthy();
  });
});

describe("attachment labels follow the app language", () => {
  it("names each kind in English and in Korean, on the chip and in the list", () => {
    const previousLocale = getLocale();
    try {
      setLocale("en");
      const en = render(<AttachmentOverlay attachments={[img1, file2, paste3]} />);
      expect(en.getByAltText("Image #1")).toBeTruthy();
      expect(en.getByText("Image #1")).toBeTruthy();
      expect(en.getByText("File #2")).toBeTruthy();
      expect(en.getByText("Pasted text #3")).toBeTruthy();
      expect(en.getByText(`+${paste3.lines} lines · ${paste3.chars} chars`)).toBeTruthy();
      en.unmount();

      setLocale("ko");
      const ko = render(<AttachmentOverlay attachments={[img1, file2, paste3]} />);
      expect(ko.getByAltText("이미지 #1")).toBeTruthy();
      expect(ko.getByText("이미지 #1")).toBeTruthy();
      expect(ko.getByText("파일 #2")).toBeTruthy();
      expect(ko.getByText("붙여넣은 텍스트 #3")).toBeTruthy();
      expect(ko.getByText(`+${paste3.lines}줄 · ${paste3.chars}자`)).toBeTruthy();
      ko.unmount();

      const chip = render(<AttachmentChip attachment={paste3} total={1} />);
      expect(chip.getByTestId("chip-count-badge").textContent).toBe(`+${paste3.lines}줄 · 1/5`);
      chip.unmount();
      const stack = render(<AttachmentChipCollapsed attachments={[img1, img1, img1, img1, img1]} slotsUsed={5} />);
      expect(stack.getByTestId("chip-count-badge").textContent).toBe("5/5 가득 참");
    } finally {
      setLocale(previousLocale);
    }
  });
});

describe("attachment remove buttons", () => {
  it("puts a named remove button beside a single chip, not inside it", () => {
    const onRemove = vi.fn();
    render(<AttachmentChip attachment={file2} total={1} onRemove={onRemove} />);
    const chip = screen.getByTestId("attachment-chip");
    const remove = screen.getByRole("button", { name: t("attachmentChip.removeAttachment", { label: file2.name }) });
    expect(remove).toBe(screen.getByTestId("attachment-chip-remove"));
    // A button inside a button is invalid and unreachable by keyboard.
    expect(chip.contains(remove)).toBe(false);
    fireEvent.click(remove);
    expect(onRemove).toHaveBeenCalledTimes(1);
    // Removing is not opening: the info popover stays closed.
    expect(screen.queryByTestId("attachment-overlay")).toBeNull();
  });

  it("names an image and a pasted text by kind and number", () => {
    const image = render(<AttachmentChip attachment={img1} total={1} onRemove={vi.fn()} />);
    expect(image.getByTestId("attachment-chip-remove").getAttribute("aria-label"))
      .toBe(t("attachmentChip.removeAttachment", { label: t("attachmentChip.imageLabel", { n: 1 }) }));
    image.unmount();
    render(<AttachmentChip attachment={paste3} total={1} onRemove={vi.fn()} />);
    expect(screen.getByTestId("attachment-chip-remove").getAttribute("aria-label"))
      .toBe(t("attachmentChip.removeAttachment", { label: t("attachmentChip.pasteLabel", { n: 3 }) }));
  });

  it("shows no remove button where nothing can remove the attachment", () => {
    render(<AttachmentChip attachment={img1} total={1} />);
    expect(screen.queryByTestId("attachment-chip-remove")).toBeNull();
  });

  it("gives every row of a stacked chip's list its own remove button", () => {
    const onRemove = vi.fn();
    render(<AttachmentChipCollapsed attachments={[img1, file2, paste3]} slotsUsed={3} onRemove={onRemove} />);
    fireEvent.click(screen.getByTestId("attachment-chip-collapsed"));
    const buttons = screen.getAllByTestId("overlay-item-remove");
    expect(buttons).toHaveLength(3);
    fireEvent.click(within(screen.getAllByTestId("overlay-item")[1]).getByRole("button", {
      name: t("attachmentChip.removeAttachment", { label: file2.name }),
    }));
    expect(onRemove).toHaveBeenCalledTimes(1);
    expect(onRemove).toHaveBeenCalledWith(file2);
  });
});
