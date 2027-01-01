import { cloneElement, createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type HTMLAttributes, type ReactElement, type ReactNode } from "react";
import { Popover, PopoverAnchor, PopoverContent } from "../../../components/ui/popover.js";
import { useTranslation } from "../../../i18n/react.js";
import { formatRelativeSessionTime } from "../../../shared/format-time.js";

export type SidebarPreviewData =
  | { kind: "browser"; title: string; url?: string; imageDataUrl?: string }
  | { kind: "conversation"; title: string; message?: string; modifiedAt: string | number; running?: boolean; waiting?: boolean }
  | { kind: "terminal"; title: string; command?: string };

interface PreviewRequest {
  setShown: (shown: boolean) => void;
  id: string;
  data: SidebarPreviewData;
  anchor: HTMLElement;
  loadPreview?: () => Promise<SidebarPreviewData>;
}
interface PreviewContextValue {
  show: (request: PreviewRequest, immediate: boolean) => void;
  hide: (leaving?: boolean, id?: string) => void;
  update: (id: string, data: SidebarPreviewData) => void;
}
function samePreviewData(a: SidebarPreviewData | null, b: SidebarPreviewData): boolean {
  if (a === b) return true;
  if (a === null || a.kind !== b.kind || a.title !== b.title) return false;
  switch (a.kind) {
    case "browser":
      return b.kind === "browser" && a.url === b.url && a.imageDataUrl === b.imageDataUrl;
    case "conversation":
      return b.kind === "conversation"
        && a.message === b.message
        && a.modifiedAt === b.modifiedAt
        && Boolean(a.running) === Boolean(b.running)
        && Boolean(a.waiting) === Boolean(b.waiting);
    case "terminal":
      return b.kind === "terminal" && a.command === b.command;
  }
}

const PreviewContext = createContext<PreviewContextValue | null>(null);

/** One window-local display channel; preview text is never added to conversation state. */
export function SidebarPreviewProvider({ children }: { children: ReactNode }) {
  const [active, setActive] = useState<PreviewRequest | null>(null);
  const activeRef = useRef<PreviewRequest | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const warmUntil = useRef(0);
  const revision = useRef(0);
  const requestedId = useRef<string | undefined>(undefined);
  const hide = useCallback((leaving = false, id?: string) => {
    if (id && requestedId.current !== id) return;
    requestedId.current = undefined;
    clearTimeout(timer.current);
    revision.current += 1;
    if (leaving && activeRef.current) warmUntil.current = Date.now() + 100;
    else if (!leaving) warmUntil.current = 0;
    // A wheel event must cancel pending hover, but should never enqueue another closed state.
    if (!activeRef.current) return;
    activeRef.current.setShown(false);
    activeRef.current = null;
    setActive(null);
  }, []);
  const show = useCallback((request: PreviewRequest, immediate: boolean) => {
    requestedId.current = request.id;
    clearTimeout(timer.current);
    const currentRevision = ++revision.current;
    const reveal = () => {
      if (activeRef.current?.id !== request.id) {
        activeRef.current?.setShown(false);
        request.setShown(true);
      }
      activeRef.current = request;
      setActive(request);
      if (request.loadPreview) {
        void request.loadPreview().then((data) => {
          if (revision.current !== currentRevision) return;
          const resolved = { ...request, data };
          activeRef.current = resolved;
          setActive(resolved);
        }).catch((error: unknown) => console.error("Sidebar preview unavailable", error));
      }
    };
    if (immediate || activeRef.current || Date.now() < warmUntil.current) reveal();
    else timer.current = setTimeout(reveal, 500);
  }, []);
  const update = useCallback((id: string, data: SidebarPreviewData) => {
    const current = activeRef.current;
    if (!current || current.id !== id) return;
    const nextData = data.kind === "browser" && current.data.kind === "browser"
      ? { ...data, imageDataUrl: data.imageDataUrl ?? (data.url === current.data.url ? current.data.imageDataUrl : undefined) }
      : data.kind === "terminal" && current.data.kind === "terminal"
        ? { ...data, command: data.command ?? (data.title === current.data.title ? current.data.command : undefined) }
        : data;
    if (samePreviewData(current.data, nextData)) return;
    const next = { ...current, data: nextData };
    activeRef.current = next;
    setActive(next);
  }, []);
  useEffect(() => {
    const dismiss = () => hide();
    const handleScroll = (event: Event) => {
      const boundary = activeRef.current?.anchor.closest("[data-sidebar-preview-boundary]");
      if (event.target === window || event.target === document || (event.target instanceof Node && boundary?.contains(event.target))) hide();
    };
    const handleKey = (event: KeyboardEvent) => { if (event.key === "Escape") hide(); };
    window.addEventListener("scroll", handleScroll, true);
    window.addEventListener("wheel", dismiss, true);
    window.addEventListener("pointerdown", dismiss, true);
    window.addEventListener("keydown", handleKey);
    window.addEventListener("resize", dismiss);
    return () => {
      clearTimeout(timer.current);
      revision.current += 1;
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("wheel", dismiss, true);
      window.removeEventListener("pointerdown", dismiss, true);
      window.removeEventListener("keydown", handleKey);
      window.removeEventListener("resize", dismiss);
    };
  }, [hide]);
  // Only the two rows changing visibility need a notification. Keep the
  // controller stable across preview edits and asynchronous image loads.
  const controller = useMemo(() => ({ show, hide, update }), [show, hide, update]);
  return <PreviewContext.Provider value={controller}>
    {children}
    {active && active.anchor.isConnected && <Popover open onOpenChange={(open) => { if (!open) hide(); }}>
      <PopoverAnchor virtualRef={{ current: { getBoundingClientRect: () => {
        const rect = active.anchor.getBoundingClientRect();
        const boundary = active.anchor.closest("[data-sidebar-preview-boundary]")?.getBoundingClientRect();
        return new DOMRect(boundary?.right ?? rect.right, rect.top, 0, rect.height);
      } } }} />
      <PopoverContent side="right" align="start" sideOffset={10} collisionPadding={8}
        role="presentation" className="pointer-events-none w-[300px] max-w-[calc(100vw-16px)] rounded-none border-0 bg-transparent p-0 shadow-none"
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onInteractOutside={(event) => event.preventDefault()}
      ><SidebarPreviewCard id={active.id} preview={active.data} /></PopoverContent>
    </Popover>}
  </PreviewContext.Provider>;
}

/** One entry's handle on the preview: what a row and its button share so either can show the same card. */
export interface SidebarPreviewHandle {
  id: string;
  /** Whether this entry's card is the one on screen (its `id` then describes the entry). */
  shown: boolean;
  show: (anchor: HTMLElement, immediate: boolean) => void;
  /** `leaving` keeps the next hover warm, as a pointer leaving does. */
  hide: (leaving: boolean) => void;
  dismiss: () => void;
}

/** The preview handle for one entry, or null outside a `SidebarPreviewProvider`. */
export function useSidebarPreview(preview: SidebarPreviewData, loadPreview?: () => Promise<SidebarPreviewData>): SidebarPreviewHandle | null {
  const context = useContext(PreviewContext);
  const id = useId();
  const hide = context?.hide;
  const update = context?.update;
  useEffect(() => () => hide?.(false, id), [hide, id]);
  const [shown, setShown] = useState(false);
  const latest = useRef({ preview, loadPreview });
  useLayoutEffect(() => {
    latest.current = { preview, loadPreview };
    if (shown) update?.(id, preview);
  }, [id, preview, loadPreview, shown, update]);
  return useMemo<SidebarPreviewHandle | null>(() => context && ({
    id,
    shown,
    show: (anchor, immediate) => {
      const { preview: data, loadPreview } = latest.current;
      context.show({ id, data, anchor, loadPreview, setShown }, immediate);
    },
    hide: (leaving) => context.hide(leaving, id),
    dismiss: () => context.hide(),
  }), [context, id, shown]);
}

/**
 * Props for a tree row that takes keyboard focus itself (its button stays out of the tab order), so focusing the row shows
 * the same card the button shows on hover.
 */
export function sidebarPreviewRowProps(handle: SidebarPreviewHandle | null): Pick<HTMLAttributes<HTMLElement>, "aria-describedby" | "onFocus" | "onBlur"> {
  if (!handle) return {};
  return {
    "aria-describedby": handle.shown ? handle.id : undefined,
    onFocus: (event) => { if (event.target === event.currentTarget) handle.show(event.currentTarget, true); },
    onBlur: (event) => { if (event.target === event.currentTarget) handle.hide(false); },
  };
}

/** The direct child must forward standard DOM event and ARIA attributes to its entry. */
export function SidebarPreviewTarget({ handle, children }: { handle: SidebarPreviewHandle | null; children: ReactElement<HTMLAttributes<HTMLElement>> }) {
  if (!handle) return children;
  const original = children.props;
  return cloneElement(children, {
    title: undefined,
    "aria-description": [original["aria-description"], original.title].filter(Boolean).join(" ") || undefined,
    "aria-describedby": handle.shown ? [original["aria-describedby"], handle.id].filter(Boolean).join(" ") : original["aria-describedby"],
    onPointerEnter: (event) => { original.onPointerEnter?.(event); handle.show(event.currentTarget, false); },
    onPointerLeave: (event) => { original.onPointerLeave?.(event); handle.hide(true); },
    onFocus: (event) => { original.onFocus?.(event); handle.show(event.currentTarget, true); },
    onBlur: (event) => { original.onBlur?.(event); handle.hide(false); },
    onClick: (event) => { original.onClick?.(event); handle.dismiss(); },
  });
}

/** The direct child must forward standard DOM event and ARIA attributes to its entry. */
export function SidebarPreviewTrigger({ preview, loadPreview, children }: {
  preview: SidebarPreviewData;
  loadPreview?: () => Promise<SidebarPreviewData>;
  children: ReactElement<HTMLAttributes<HTMLElement>>;
}) {
  const handle = useSidebarPreview(preview, loadPreview);
  return <SidebarPreviewTarget handle={handle}>{children}</SidebarPreviewTarget>;
}

export function SidebarPreviewCard({ id, preview }: { id: string; preview: SidebarPreviewData }) {
  const { t } = useTranslation();
  let domain = "";
  if (preview.kind === "browser" && preview.url && URL.canParse(preview.url)) {
    const url = new URL(preview.url);
    domain = url?.protocol === "file:" ? t("sidebarPreview.localFile") : url?.hostname ?? "";
  }
  return <div id={id} role="tooltip" data-testid="sidebar-preview" className="overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground ave-surface-floating text-body-sm motion-reduce:transition-none">
    {preview.kind === "browser" && preview.imageDataUrl && <img className="h-[150px] w-full object-cover object-top border-b border-border" src={preview.imageDataUrl} alt="" />}
    {preview.kind === "terminal" && preview.command && <div className="truncate px-3 py-2 font-mono text-micro" style={{ background: "hsl(var(--p-code-dark-bg))", color: "hsl(var(--p-code-dark-fg))" }}>❯ {preview.command}</div>}
    <div className="flex flex-col gap-1 px-3 py-2.5">
      <div className="font-semibold break-words">{preview.title}</div>
      {preview.kind === "browser" && domain && <div className="text-micro text-muted-foreground">{domain}</div>}
      {preview.kind === "conversation" && <>
        {preview.message && <div className="line-clamp-2 break-words">{preview.message}</div>}
        <div className="flex items-center gap-2 text-micro text-muted-foreground">
          <span>{formatRelativeSessionTime(preview.modifiedAt, t)}</span>
          {preview.running && <span className="rounded-full border border-border px-1.5 text-dense">{t("sidebarPreview.running")}</span>}
          {preview.waiting && (
            // The signal pill: the wash, foreground words and the dot, never the colour alone (docs/DESIGN.md, Signal).
            <span className="inline-flex items-center gap-1 rounded-full bg-signal-wash px-1.5 text-dense text-foreground" data-testid="sidebar-preview-waiting" data-signal="answer">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-signal-fill shadow-(--signal-dot-ring)" aria-hidden="true" />
              {t("pendingAnswerDot.label")}
            </span>
          )}
        </div>
      </>}
    </div>
  </div>;
}
