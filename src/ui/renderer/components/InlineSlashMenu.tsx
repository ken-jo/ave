/** Portal past composer overflow clipping; retain textarea focus by selecting on mousedown and handling keyboard input in
 * Composer. */
import { memo, useRef } from "react";
import { createPortal } from "react-dom";
import type { RefObject } from "react";
import { useTranslation } from "../../../i18n/react.js";
import { CATEGORY_ICON, catLabel } from "./slash-picker-data.js";
import { useCaretAnchoredBox } from "../hooks/use-caret-anchored-box.js";
import type { InlineSlashItem } from "../hooks/use-inline-slash-menu.js";
import {
  useNativeContextMenu,
  type NativeContextMenuHandlers,
} from "../hooks/use-native-context-menu.js";

interface InlineSlashMenuProps {
  open: boolean;
  items: InlineSlashItem[];
  activeIndex: number;
  anchorRef: RefObject<HTMLTextAreaElement | null>;
  onHover: (index: number) => void;
  onSelect: (index: number) => void;
}

type SlashOptionProps = Pick<InlineSlashMenuProps, "onHover" | "onSelect"> & {
  item: InlineSlashItem;
  index: number;
  active: boolean;
  openNativeContextMenu: ReturnType<typeof useNativeContextMenu>;
};

// Navigation only changes the old and new active rows. Keep the full list for pointer access and scrolling.
const SlashOption = memo(function SlashOption({
  item, index, active, onHover, onSelect, openNativeContextMenu,
}: SlashOptionProps) {
  const Icon = CATEGORY_ICON[item.category];
  return (
    <div
      role="option"
      aria-selected={active}
      data-active={active}
      data-testid={`inline-slash-item-${index}`}
      onMouseEnter={() => onHover(index)}
      onContextMenu={(event) => openNativeContextMenu(event, "command-item", {
        "command.activate": () => onSelect(index),
        "command.copy": () => navigator.clipboard.writeText(item.label),
      } as NativeContextMenuHandlers)}
      onMouseDown={(e) => {
        // Keep textarea focus — select without stealing the caret.
        e.preventDefault();
        if (e.button !== 0) return;
        onHover(index);
        onSelect(index);
      }}
      className={`flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 ${
        active ? "bg-accent text-accent-foreground" : "text-foreground"
      }`}
    >
      <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <span className={`${item.category === "command" ? "font-mono " : ""}text-micro`}>
        {item.label}
      </span>
      {item.hint && (
        <span className="ml-auto truncate text-dense text-muted-foreground">{item.hint}</span>
      )}
      <span className="ml-1 shrink-0 text-tiny uppercase text-muted-foreground/(--opacity-strong)">
        {catLabel(item.category)}
      </span>
    </div>
  );
});

export function InlineSlashMenu({
  open,
  items,
  activeIndex,
  anchorRef,
  onHover,
  onSelect,
}: InlineSlashMenuProps) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLDivElement>(null);
  const openNativeContextMenu = useNativeContextMenu();
  // Shared with the `@` mention menu — the box is the same, the rows are not.
  const anchor = useCaretAnchoredBox({
    open,
    anchorRef,
    listRef,
    activeIndex,
    itemCount: items.length,
  });

  if (!open || !anchor || items.length === 0) return null;

  return createPortal(
    <div
      data-testid="inline-slash-menu"
      role="listbox"
      className="fixed z-50 max-h-72 overflow-y-auto rounded-lg bg-popover p-1 text-popover-foreground shadow-[var(--elevation-floating)] scrollbar-thin"
      style={{ left: anchor.left, width: anchor.width, bottom: anchor.bottom }}
      ref={listRef}
    >
      {items.map((item, index) => (
        <SlashOption
          key={item.key}
          item={item}
          index={index}
          active={index === activeIndex}
          onHover={onHover}
          onSelect={onSelect}
          openNativeContextMenu={openNativeContextMenu}
        />
      ))}
      <div className="px-2 pb-1 pt-1.5 text-tiny text-muted-foreground">
        {t("slashPicker.inlineHint")}
      </div>
    </div>,
    document.body,
  );
}
