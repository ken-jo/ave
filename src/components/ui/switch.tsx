"use client"

import * as React from "react"
import { Switch as SwitchPrimitive } from "radix-ui"

import { cn } from "#lib/utils"

function Switch({
  className,
  size = "default",
  ...props
}: React.ComponentProps<typeof SwitchPrimitive.Root> & {
  size?: "sm" | "default"
}) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      data-size={size}
      data-depth="sink"
      data-depth-role="track"
      className={cn(
        // A recessed track (its fill eases on the standard curve) under a raised thumb that springs across; the focus
        // outline is drawn at once and never in the transition.
        "peer group/switch relative inline-flex shrink-0 items-center rounded-full bg-sink p-px shadow-(--depth-sink) transition-[background-color] duration-(--motion-fast) ease-standard after:absolute after:-inset-x-3 after:-inset-y-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring aria-invalid:outline aria-invalid:outline-destructive-fill data-[size=default]:h-[18.4px] data-[size=default]:w-[32px] data-[size=sm]:h-[14px] data-[size=sm]:w-[24px] data-[state=checked]:bg-primary disabled:cursor-not-allowed disabled:opacity-50",
        className
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        data-depth="raise"
        data-depth-role="control"
        className="pointer-events-none block size-4 translate-x-0 rounded-full bg-linear-to-b from-raise-top to-raise-bottom shadow-(--depth-raise) transition-transform duration-(--motion-base) ease-spring group-data-[size=sm]/switch:size-3 group-data-[state=checked]/switch:translate-x-[calc(100%-2px)]"
      />
    </SwitchPrimitive.Root>
  )
}

export { Switch }
