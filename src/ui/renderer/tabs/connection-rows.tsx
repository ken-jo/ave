import type { ReactNode } from "react";
import { Badge } from "../../../components/ui/badge.js";
import { cn } from "../../../lib/utils.js";
import type { OwnComputerWay } from "../../../shared/own-computers.js";

const WAY_NAMES: Record<OwnComputerWay, string> = { tailscale: "Tailscale", ngrok: "ngrok" };

export function Rows({ children }: { children: ReactNode }) {
  return <div className="divide-y divide-border overflow-hidden rounded-lg bg-card shadow-(--depth-plane)">{children}</div>;
}

export function Row({ name, kind, way, detail, live, children }: {
  name: string;
  /** What this connection is for, and in which direction. */
  kind?: string;
  /** Over what the two computers reach each other. */
  way?: OwnComputerWay;
  detail?: string;
  /** Absent: the line describes something and has no state. */
  live?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3.5 py-3">
      <div className="min-w-0 flex-[1_1_14rem] text-body-sm">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 font-medium">
          <span className="min-w-0 break-words">{name}</span>
          {kind ? <Badge variant="secondary" className="font-normal">{kind}</Badge> : null}
          {way ? <Badge variant="outline" className="font-normal text-muted-foreground">{WAY_NAMES[way]}</Badge> : null}
        </div>
        {detail ? (
          <div className="flex min-w-0 items-center gap-2 text-micro text-muted-foreground">
            {live === undefined ? null : <span aria-hidden="true" className={cn("h-1.5 w-1.5 shrink-0 rounded-full", live ? "bg-success-fill" : "bg-muted-foreground/(--opacity-half)")} />}
            <span className="min-w-0 break-words">{detail}</span>
          </div>
        ) : null}
      </div>
      {children ? <div className="flex shrink-0 flex-wrap gap-2">{children}</div> : null}
    </div>
  );
}
