/** Keep focus in the textarea; Composer drives keyboard navigation and useCaretAnchoredBox supplies shared anchor geometry. */
import { useRef } from "react";
import { createPortal } from "react-dom";
import type { RefObject } from "react";
import { Database, FileText, FormInput } from "lucide-react";
import { useTranslation } from "../../../i18n/react.js";
import { useCaretAnchoredBox } from "../hooks/use-caret-anchored-box.js";
import type { ResourceMentionItem } from "../hooks/use-resource-mention.js";

interface ResourceMentionMenuProps {
  open: boolean;
  limitReached: boolean;
  items: ResourceMentionItem[];
  activeIndex: number;
  anchorRef: RefObject<HTMLTextAreaElement | null>;
  onHover: (index: number) => void;
  onSelect: (index?: number) => void;
}

export function ResourceMentionMenu({
  open,
  limitReached,
  items,
  activeIndex,
  anchorRef,
  onHover,
  onSelect,
}: ResourceMentionMenuProps) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLDivElement>(null);
  const anchor = useCaretAnchoredBox({
    open: open || limitReached,
    anchorRef,
    listRef,
    activeIndex,
    itemCount: items.length,
  });

  if (!anchor || (!open && !limitReached)) return null;

  return createPortal(
    <div
      data-testid="resource-mention-menu"
      role={open ? "listbox" : undefined}
      className="fixed z-50 max-h-72 overflow-y-auto rounded-lg bg-popover p-1 text-popover-foreground shadow-[var(--elevation-floating)] scrollbar-thin"
      style={{ left: anchor.left, width: anchor.width, bottom: anchor.bottom }}
      ref={listRef}
    >
      {items.map((item, index) => {
        const active = index === activeIndex;
        return (
          <div
            key={item.key}
            role="option"
            aria-selected={active}
            aria-disabled={item.unavailableReason !== undefined}
            data-active={active}
            data-testid={`resource-mention-item-${index}`}
            onMouseEnter={() => onHover(index)}
            onMouseDown={(event) => {
              // Keep textarea focus — select without stealing the caret.
              event.preventDefault();
              onHover(index);
              onSelect(index);
            }}
            className={`flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 ${
              active ? "bg-accent text-accent-foreground" : "text-foreground"
            }`}
          >
            {/*
              A different icon for a template, because accepting one does something
              different: it opens a form instead of attaching. The footer hint below
              follows the active row for the same reason — an icon distinguishes the rows
              but does not change what a sentence underneath them says.
            */}
            {item.target.kind === "file" ? (
              <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            ) : item.target.kind === "template" ? (
              <FormInput className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <Database className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            )}
            <span className={`truncate text-micro${item.unavailableReason ? " opacity-(--opacity-strong)" : ""}`}>
              {item.label}
            </span>
            {item.target.kind === "template" ? (
              <span
                className="shrink-0 rounded border border-border px-1 text-tiny text-muted-foreground"
                data-testid={`resource-mention-template-badge-${index}`}
              >
                {t("composer.resourceMentionTemplateBadge")}
              </span>
            ) : null}
            <span className="ml-auto truncate pl-2 text-dense text-muted-foreground">
              {item.unavailableReason ?? item.hint}
            </span>
          </div>
        );
      })}
      {/*
        Follows the ACTIVE row, because the two kinds of row answer Enter differently and
        the icon does not change what this sentence says. A fixed "Enter attaches the
        resource" is simply false while a template row is selected.
      */}
      {limitReached ? (
        <div role="status" className="px-2 py-1.5 text-tiny text-muted-foreground" data-testid="resource-mention-limit">
          {t("fileSearch.limitReached")}
        </div>
      ) : null}
      {open ? <div
        className="px-2 pb-1 pt-1.5 text-tiny text-muted-foreground"
        data-testid="resource-mention-hint"
      >
        {t(items[activeIndex]?.target.kind === "template"
          ? "composer.resourceMentionTemplateHint"
          : items[activeIndex]?.target.kind === "file"
            ? "composer.fileMentionHint"
            : "composer.resourceMentionHint")}
      </div> : null}
    </div>,
    document.body,
  );
}
