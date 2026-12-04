import { useMemo } from "react";
import { encode } from "../../../../resources/vendor/qr/encoder.mjs";

export function TailnetOriginQr({ origin, label }: { origin: string; label: string }) {
  const { size, path } = useMemo(() => {
    const { size, data } = encode(origin, { border: 4 });
    const path = data.flatMap((row, y) => row.flatMap((dark, x) => dark ? [`M${x} ${y}h1v1h-1z`] : [])).join("");
    return { size, path };
  }, [origin]);

  return (
    <svg className="size-28 shrink-0" viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges" role="img" aria-label={label}>
      <rect width={size} height={size} fill="hsl(var(--qr-quiet-zone))" />
      <path d={path} fill="hsl(var(--qr-module))" />
    </svg>
  );
}
