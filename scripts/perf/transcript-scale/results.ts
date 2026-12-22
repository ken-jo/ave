import { parseArgs } from "node:util";

export const ITERATIONS = 7;

export function parseOptions(args: string[]) {
  const { values } = parseArgs({
    args,
    options: { "view-state": { type: "boolean" }, pages: { type: "boolean" }, "repository-only": { type: "boolean" }, trials: { type: "string" }, sizes: { type: "string", default: "10M" }, json: { type: "boolean", default: false }, compare: { type: "string" } },
  });
  const sizes = values.sizes.split(",").map(token => {
    const match = /^([1-9]\d*)(M|G)$/.exec(token);
    if (!match) throw new Error("Expected positive sizes such as 10M,100M,1G,3G");
    const size = Number(match[1]) * (match[2] === "G" ? 1024 : 1);
    if (!Number.isSafeInteger(size * 1024 * 1024)) throw new Error("Size out of range");
    return size;
  });
  if (new Set(sizes).size !== sizes.length) throw new Error("Duplicate size");
  if (values.compare !== undefined && !values.compare.trim()) throw new Error("Expected a git ref");
  if (values["view-state"] && (!values.compare || values.pages || values["repository-only"])) throw new Error("View state requires a separate comparison");
  if (values.pages) values["repository-only"] = true;
  if (values.trials && !values["repository-only"] && !values["view-state"]) throw new Error("Trials require repository-only or view-state mode");
  if (values.trials !== undefined && !["7", "30"].includes(values.trials)) throw new Error("Expected 7 or 30 trials");
  return { ...(values["repository-only"] ? { repositoryOnly: true, trials: Number(values.trials ?? ITERATIONS) } : {}),
    ...(values["view-state"] ? { viewState: true, trials: Number(values.trials ?? 30) } : {}),
    ...(values.pages ? { pages: true } : {}), sizes, json: values.json, compare: values.compare };
}

type Metric = { median: number; p90: number; n: number; over25?: number };
export type Sample = Record<string, number | number[]> | { error: string };
export type Stage =
  | { status: "ok"; metrics: Record<string, Metric> }
  | { status: "failed"; error: string };

export function summarize(samples: Sample[], iterations = ITERATIONS): Stage {
  const pages: Record<string, number | number[]>[] = [];
  for (const sample of samples) {
    if ("error" in sample) return { status: "failed", error: String(sample.error) };
    pages.push(sample);
  }
  if (pages.length !== iterations + 1) return { status: "failed", error: "incomplete samples" };
  const [warmup, ...measured] = pages;
  const metrics: Record<string, Metric> = {};
  for (const [key, first] of Object.entries(warmup)) {
    const width = Array.isArray(first) ? first.length : 1;
    const values = [];
    for (const page of measured) {
      const sample = page[key];
      const group = Array.isArray(sample) ? sample : [sample];
      if (!width || group.length !== width || !group.every(Number.isFinite)) {
        return { status: "failed", error: `invalid ${key}` };
      }
      values.push(...group);
    }
    values.sort((a, b) => a - b);
    const n = values.length;
    metrics[key] = {
      median: values[Math.ceil(n * 0.5) - 1], p90: values[Math.ceil(n * 0.9) - 1], n,
      ...(key === "frameMs" ? { over25: values.filter(value => value > 25).length } : {}),
    };
  }
  return Object.keys(metrics).length ? { status: "ok", metrics } : { status: "failed", error: "no metrics" };
}

export type SizeRow = {
  sizeMiB: number;
  open?: Stage;
  scan: Stage;
  renderer?: Stage;
  fourTiles?: Stage;
  index?: Record<string, Stage>;
};
type Run = { sha: string; rows: SizeRow[] };

function cell(stage: Stage | undefined, metric?: Metric) {
  if (stage?.status === "failed") return `failed (${stage.error})`;
  if (!metric) return "—";
  const slow = metric.over25 === undefined ? "" : ` · ${metric.over25}/${metric.n} >25 ms`;
  const format = (value: number) => Number.isInteger(value) ? String(value) : value.toFixed(2);
  return `${format(metric.median)} (${format(metric.p90)})${slow}`;
}

export function compareTable(base: Run, head: Run) {
  const lines = [
    `| MiB | Metric | Base ${base.sha.slice(0, 10)} median (p90) | Head ${head.sha.slice(0, 10)} median (p90) | Base / head |`,
    "|---:|---|---:|---:|---:|",
  ];
  for (const current of head.rows) {
    const starting = base.rows.find(row => row.sizeMiB === current.sizeMiB);
    if (!starting) throw new Error("Missing comparison size");
    for (const key of ["open", "scan", "renderer", "fourTiles"] as const) {
      const a = starting[key], b = current[key];
      if (!a && !b) continue;
      const left = a?.status === "ok" ? a.metrics : {};
      const right = b?.status === "ok" ? b.metrics : {};
      const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
      if (!keys.size) keys.add("");
      for (const name of keys) {
        const x = left[name], y = right[name];
        const ratio = x?.median > 0 && y?.median > 0 ? `${(x.median / y.median).toFixed(2)}×` : "—";
        lines.push(`| ${current.sizeMiB} | ${key} ${name} | ${cell(a, x)} | ${cell(b, y)} | ${ratio} |`);
      }
    }
  }
  return lines.join("\n");
}

export function repositoryTable(base: Run, head: Run) {
  const lines = [
    "| Scenario | OS | MiB | Base median (p90) ms | PR median (p90) ms | Speedup | Peak MiB | Target | Result |",
    "|---|---|---:|---:|---:|---:|---:|---|---|",
  ];
  for (const row of head.rows) {
    const size = row.sizeMiB;
    const before = base.rows.find(other => other.sizeMiB === size);
    if (!before) throw new Error("Missing comparison size");
    for (const name of ["scan", "index-cold", "index-latest16", "index-navigation", "index-append1", "index-recover"]) {
      const a = name === "scan" ? before.scan : before.index?.[name];
      const b = name === "scan" ? row.scan : row.index?.[name];
      const key = name === "scan" ? "scanMs" : "ms";
      const x = a?.status === "ok" ? a.metrics[key] : undefined;
      const y = b?.status === "ok" ? b.metrics[key] : undefined;
      const peak = b?.status === "ok" ? (b.metrics.peakMiB ?? b.metrics.peakRssMiB) : undefined;
      const ratio = x && y && x.median > 0 && y.median > 0 ? `${(x.median / y.median).toFixed(2)}×` : "—";
      const target = name === "scan" && size === 3072 ? 4000 : size === 1024 || size === 3072
        ? name === "index-cold" ? size / 1024 * 8000 : name === "index-latest16" ? 50 : undefined : undefined;
      const pass = y && (!target || y.p90 <= target) && (name !== "scan" || size !== 3072 || (peak && peak.p90 <= 384));
      const goal = target ? `≤${target} ms` : name === "index-append1" ? "0 scans/rewrites" : "exact";
      const result = !pass ? "FAIL" : target && y.n < 30 ? "sample" : "pass";
      lines.push(`| ${name} | ${process.platform} | ${size} | ${a ? cell(a, x) : "unavailable"} | ${cell(b, y)} | ${ratio} | ${peak?.p90.toFixed(1) ?? "—"} | ${goal} | ${result} |`);
    }
  }
  return lines.join("\n");
}
