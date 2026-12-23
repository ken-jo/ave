import * as React from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "../../lib/utils.js";
import { OnboardingDialogKindContext, registerOpenModal } from "./modal-presence.js";

/**
 * Modal v1 — solid card surface
 * ─────────────────────────────────────────────────────────────────────────
 *  Centered modals use a solid `bg-card` body so body text remains readable
 *  against the dimmed + blurred overlay behind. The earlier "glass" variant
 *  (`bg-action-view/5`) only worked for OverlayCard which floats directly
 *  over the chat surface — over a darkened backdrop, the 5% accent tint
 *  let the dim bleed through and washed out the content.
 *
 *  Visual contract:
 *    - DialogOverlay: themed --overlay backdrop + soft blur
 *    - DialogContent: solid `bg-card` + subtle accent border so the modal
 *      still picks up the bundle accent without sacrificing legibility.
 *      OverlayCard keeps its own glass styling (still applies to routine
 *      notification cards which never compete with a backdrop).
 *
 *  Size variants:
 *    sm   max-w-md  (448px)  — confirmations
 *    md   max-w-lg  (512px)  — default
 *    lg   max-w-2xl (672px)  — approval / queue / session detail
 *    xl   max-w-3xl (768px)  — multi-tab consoles
 *    2xl  max-w-5xl (1024px) — settings (plugin detail / per-section saves)
 *
 *  Consumers normally just write `<DialogContent size="lg">`. Specialized
 *  dialogs that need edge-to-edge inner sections
 *  can pass `className="p-0"` to drop the outer padding while keeping the
 *  card surface intact.
 */

/**
 * A dialog that its parent mounts only while it is open (`{item && <MoveDialog item={item} />}`) would vanish the moment
 * the parent drops it, before its exit can play. `HoldWhileClosing` keeps the last element it was given on screen, from
 * that snapshot and closed, until every dialog content inside it has left; then it drops it. Each open is a fresh
 * instance, so state a dialog sets up at mount starts over the next time it opens.
 *
 *   <HoldWhileClosing>{item && <MoveDialog item={item} />}</HoldWhileClosing>
 */
type Hold = { closing: boolean; attach: () => () => void };
const HoldContext = React.createContext<Hold | null>(null);

function HoldWhileClosing({ children }: { children: React.ReactNode }) {
  const open = React.isValidElement(children);
  const [held, setHeld] = React.useState<{ element: React.ReactElement; key: number; closing: boolean } | null>(null);
  // Derived from props during render: a new open starts a new instance, a close keeps the last element.
  if (open && (held === null || held.closing || held.element !== children)) {
    setHeld({ element: children, key: held === null || held.closing ? (held?.key ?? 0) + 1 : held.key, closing: false });
  } else if (!open && held !== null && !held.closing) {
    setHeld({ ...held, closing: true });
  }
  const contents = React.useRef(0);
  const closing = held?.closing ?? false;
  // Stable, so a content's ref callback does not detach and reattach when the hold starts closing.
  const dropIfEmpty = React.useCallback(() => {
    if (contents.current === 0) setHeld((current) => current?.closing ? null : current);
  }, []);
  const attach = React.useCallback(() => {
    contents.current += 1;
    return () => {
      contents.current -= 1;
      dropIfEmpty();
    };
  }, [dropIfEmpty]);
  const hold = React.useMemo<Hold>(() => ({ closing, attach }), [closing, attach]);
  // A closed dialog with no content on screen (it never opened, or it has already left) has nothing to wait for.
  React.useEffect(() => {
    if (closing) dropIfEmpty();
  }, [closing, dropIfEmpty]);
  if (held === null) return null;
  return <HoldContext.Provider value={hold}><React.Fragment key={held.key}>{held.element}</React.Fragment></HoldContext.Provider>;
}

/** Whether the enclosing dialog is open, for the overlay to stop taking the pointer while it exits. */
const DialogOpenContext = React.createContext(true);

/** The dialog root; inside a `HoldWhileClosing` that is closing, it is closed whatever its own `open` says. */
function Dialog({ open, defaultOpen, onOpenChange, ...props }: React.ComponentProps<typeof DialogPrimitive.Root>) {
  const hold = React.useContext(HoldContext);
  // An uncontrolled dialog is tracked here, so the overlay knows when it is closing.
  const [uncontrolled, setUncontrolled] = React.useState(defaultOpen ?? false);
  const shown = hold?.closing ? false : (open ?? uncontrolled);
  const change = React.useCallback((next: boolean) => {
    if (open === undefined) setUncontrolled(next);
    onOpenChange?.(next);
  }, [open, onOpenChange]);
  return (
    <DialogOpenContext.Provider value={shown}>
      <DialogPrimitive.Root open={shown} onOpenChange={change} {...props} />
    </DialogOpenContext.Provider>
  );
}
const DialogPortal = DialogPrimitive.Portal;
const DialogClose = DialogPrimitive.Close;

const DialogOverlay = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, style, ...props }, ref) => {
  // Radix gives the overlay an inline `pointer-events: auto`; an exiting overlay must not take the pointer (Motion: never
  // block input), and the inline style outranks the stylesheet, so the closed state is set here.
  const open = React.useContext(DialogOpenContext);
  // The dim is the same everywhere because it is only a dim. A backdrop blur is painted over the sharp original, so on the
  // translucent glass surfaces (rail, sidebar, title band) the text shows through its own blur, and a live page's native
  // view below this document is not blurred at all.
  return (
    <DialogPrimitive.Overlay
      ref={ref}
      className={cn(
        "ave-dialog-overlay fixed inset-0 z-50 bg-[hsl(var(--overlay)/0.72)]",
        className,
      )}
      style={open ? style : { ...style, pointerEvents: "none" }}
      {...props}
    />
  );
});
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName;

const dialogContentVariants = cva(
  [
    "fixed left-[50%] top-[50%] z-50 grid translate-x-[-50%] translate-y-[-50%] gap-4",
    "w-[calc(100vw-32px)] max-h-[90dvh] overflow-y-auto",
    "border border-action-view/30 bg-card text-card-foreground shadow-e3 rounded-lg",
    "ave-dialog-content p-6",
  ].join(" "),
  {
    variants: {
      size: {
        sm: "max-w-md",
        md: "max-w-lg",
        lg: "max-w-2xl",
        xl: "max-w-3xl",
        "2xl": "max-w-5xl",
      },
    },
    defaultVariants: {
      size: "md",
    },
  },
);

interface DialogContentProps
  extends React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content>,
    VariantProps<typeof dialogContentVariants> {}

const DialogContent = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  DialogContentProps
>(({ className, size, onPointerDownOutside, ...props }, ref) => {
  // The wrapper renders while the dialog is closed too; only the content NODE exists while it is open (Radix unmounts it
  // after the exit animation), so the node's attach and detach are what count as the modal opening and closing.
  const attach = React.useContext(HoldContext)?.attach;
  const open = React.useContext(DialogOpenContext);
  // What this open dialog counts as for onboarding: a decision, unless its owner (Welcome) says it is its own.
  const onboardingKind = React.useContext(OnboardingDialogKindContext);
  // Radix defers a left press outside to the click that ends it, and an exiting content still listens. A press that
  // starts while the dialog exits (say, on the control that opens it again) would then dismiss the dialog its own click
  // just reopened, so each press keeps the state it started in and only a press begun while open may dismiss.
  const openRef = React.useRef(open);
  React.useLayoutEffect(() => {
    openRef.current = open;
  }, [open]);
  // The listener stands only while the content node does (open, or held through its exit): a closed dialog's wrapper
  // listens to nothing.
  const pressesWhileClosed = React.useRef(new WeakSet<Event>());
  const notePress = React.useCallback((event: PointerEvent) => {
    if (!openRef.current) pressesWhileClosed.current.add(event);
  }, []);
  // A refused press is not an outside press of an open dialog, so the caller's onPointerDownOutside never hears of it; a
  // press begun while open reaches it as before.
  const pointerDownOutside = React.useCallback<NonNullable<DialogContentProps["onPointerDownOutside"]>>((event) => {
    if (pressesWhileClosed.current.has(event.detail.originalEvent)) {
      event.preventDefault();
      return;
    }
    onPointerDownOutside?.(event);
  }, [onPointerDownOutside]);
  const releaseRef = React.useRef<(() => void) | null>(null);
  const contentRef = React.useCallback((node: HTMLDivElement | null) => {
    releaseRef.current?.();
    if (node) {
      const releaseModal = registerOpenModal(onboardingKind);
      const releaseHold = attach?.();
      const doc = node.ownerDocument;
      doc.addEventListener("pointerdown", notePress, true);
      releaseRef.current = () => {
        doc.removeEventListener("pointerdown", notePress, true);
        releaseModal();
        releaseHold?.();
      };
    } else releaseRef.current = null;
    if (typeof ref === "function") ref(node);
    else if (ref) ref.current = node;
  }, [ref, attach, notePress, onboardingKind]);
  return (
    <DialogPortal>
      <DialogOverlay />
      <DialogPrimitive.Content
        ref={contentRef}
        className={cn(dialogContentVariants({ size }), className)}
        {...props}
        onPointerDownOutside={pointerDownOutside}
        // An exiting dialog is no longer the target of anything, keyboard included (Motion: never block input), and no
        // locator or role query counts it next to the live one (Motion: locator hygiene).
        inert={!open}
        data-motion-exiting={open ? undefined : ""}
        aria-hidden={open ? undefined : true}
      />
    </DialogPortal>
  );
});
DialogContent.displayName = DialogPrimitive.Content.displayName;

function DialogHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "flex flex-col space-y-1.5 text-center sm:text-left",
        className,
      )}
      {...props}
    />
  );
}

function DialogFooter({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "flex flex-col-reverse gap-2 sm:flex-row sm:justify-end sm:space-x-2 sm:gap-0",
        className,
      )}
      {...props}
    />
  );
}

const DialogTitle = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title
    ref={ref}
    className={cn("text-lg font-semibold leading-none tracking-tight", className)}
    {...props}
  />
));
DialogTitle.displayName = DialogPrimitive.Title.displayName;

const DialogDescription = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description
    ref={ref}
    className={cn("text-body-sm text-muted-foreground", className)}
    {...props}
  />
));
DialogDescription.displayName = DialogPrimitive.Description.displayName;

export {
  Dialog,
  HoldWhileClosing,
  DialogClose,
  DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
};
