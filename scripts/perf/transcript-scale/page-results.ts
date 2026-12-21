import { platform } from "node:os";

type Trial = {
  openMs: number; receiveMs: number; repeatMs: number; firstByteMs: number; verifyMs: number;
  reads: number; envelope: number; heapMiB: number; externalMiB: number; postGcMiB: number; peakMiB: number;
};
export type PageResult = {
  sizeMiB: number; digest?: string; status: "ok" | "failed" | "unavailable";
  baselineMiB?: number; coldOpenMs?: number; warmup?: Trial; trials?: Trial[];
  traversal?: { durationMs: number; frames: number; crossings: number; reversals: number; maxEnvelope: number };
};

export function pageTable(base: PageResult[], head: PageResult[]) {
  const lines = [
    "| Scenario | OS | Size | Base median / p90 | PR median / p90 (structuredClone harness) | Speedup | Peak memory | Target | Result |",
    "|---|---|---:|---:|---:|---:|---:|---|---|",
  ];
  for (const row of head) {
    const before = base.find(item => item.sizeMiB === row.sizeMiB);
    if (!before || (before.digest && row.digest && before.digest !== row.digest)) throw new Error("Fixture mismatch");
    for (const [name, key, target] of [
      ["page-receive", "receiveMs", "p90 ≤100 ms"], ["page-fan-in", "reads", "4 requests → 1 read"],
      ["page-envelope", "envelope", "max ≤524288 B"], ["page-repeat", "repeatMs", "ms"],
      ["indexed-open", "openMs", "ms"],
    ] as const) {
      const sample = (item: PageResult) => {
        const values = item.trials?.map(trial => trial[key]).sort((a, b) => a - b);
        if (!values?.length || !values.every(Number.isFinite)) return { label: item.status === "unavailable" ? "unavailable" : "failed" };
        const median = values[Math.ceil(values.length / 2) - 1], p90 = values[Math.ceil(values.length * 0.9) - 1];
        const cell = (v: number) => Number.isInteger(v) ? String(v) : v.toFixed(2);
        return { median, p90, values, label: `${cell(median)} / ${cell(p90)}` };
      };
      const a = sample(before), b = sample(row);
      const speedup = a.median && b.median ? `${(a.median / b.median).toFixed(2)}×` : "—";
      const peak = row.trials?.length ? `${Math.max(...row.trials.map(t => t.peakMiB)).toFixed(1)} MiB` : "—";
      const status = !b.values ? b.label : b.values.length < 30 ? "diagnostic"
        : key === "reads" ? (b.values.every(n => n === 1) ? "pass" : "fail")
        : key === "envelope" ? (Math.max(...b.values, row.traversal?.maxEnvelope ?? 0, row.warmup?.envelope ?? 0) <= 524288 ? "pass" : "fail")
        : key === "receiveMs" ? (b.p90 <= 100 ? "harness pass, IPC gate open" : "harness fail, IPC gate open") : "measured";
      lines.push([ "", name, platform(), `${row.sizeMiB} MiB`, a.label, b.label, speedup, peak, target, status, "" ].join(" | ").trim());
    }
  }
  return lines.join("\n");
}
