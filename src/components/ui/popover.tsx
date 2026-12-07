import * as React from "react";
import { Popover as PopoverPrimitive } from "radix-ui";
import { cn } from "../../lib/utils.js";
import { useClosingLayerGuard } from "./closing-layer.js";

const Popover = PopoverPrimitive.Root;
const PopoverTrigger = PopoverPrimitive.Trigger;
const PopoverAnchor = PopoverPrimitive.Anchor;

const PopoverContent = React.forwardRef<
  React.ElementRef<typeof PopoverPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Content>
>(({ className, align = "center", sideOffset = 4, onInteractOutside, onEscapeKeyDown, onCloseAutoFocus, ...props }, ref) => {
  const guard = useClosingLayerGuard(ref);
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        ref={guard.ref}
        align={align}
        sideOffset={sideOffset}
        className={cn("ave-float z-50 w-72 origin-(--radix-popover-content-transform-origin) rounded-md border bg-popover p-4 text-popover-foreground shadow-e3", className)}
        {...props}
        onInteractOutside={guard.outside(onInteractOutside)}
        onEscapeKeyDown={guard.escapeKey(onEscapeKeyDown)}
        onCloseAutoFocus={guard.closeAutoFocus(onCloseAutoFocus)}
      />
    </PopoverPrimitive.Portal>
  );
});
PopoverContent.displayName = PopoverPrimitive.Content.displayName;

export { Popover, PopoverTrigger, PopoverAnchor, PopoverContent };
