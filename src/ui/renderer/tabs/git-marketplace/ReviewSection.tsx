/** One titled part of the install window. */
import type { ReactNode } from "react";

export function ReviewSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-1.5 border-t border-border/(--opacity-medium) pt-3 first:border-t-0 first:pt-0">
      <h4 className="text-micro font-semibold uppercase tracking-wide text-muted-foreground">{title}</h4>
      <div className="text-body-sm">{children}</div>
    </section>
  );
}
