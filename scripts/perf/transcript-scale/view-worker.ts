import { window } from "./dom.js";
import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { join } from "node:path";
import { getHeapStatistics } from "node:v8";
import { createHash } from "node:crypto";
import React, { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import type { ChatEntry } from "../../../src/lib/chat-stream-state.js";
import { MIB, STRIDE, turn } from "./fixture.js";

Object.assign(globalThis, { React });
const [, , dir, args] = process.argv;
const options = JSON.parse(args);
const require = createRequire(import.meta.url);
const stats = (samples: number[]) => {
  const sorted = samples.slice().sort((a, b) => a - b);
  return { median: (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2, p90: sorted[Math.ceil(sorted.length * 0.9) - 1], samples };
};
function memory() {
  const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
  return { rss, heapUsed, external, arrayBuffers, peakKiB: process.resourceUsage().maxRSS };
}

interface ColumnProps {
  useInteractions: typeof import("../../../src/ui/renderer/hooks/use-transcript-interactions.js").useTranscriptInteractions;
  view: import("../../../src/ui/renderer/state/transcript-view.js").TranscriptView;
  port: { current: HTMLDivElement };
  children?: React.ReactNode;
}

function Column({ useInteractions, view, port, children }: ColumnProps) {
  useInteractions(view, port, false);
  return children;
}

function fixtureTurn(lib: ReturnType<typeof require>, i: number): ChatEntry[] {
  const rows = turn(i).trim().split("\n").map((line, j) => lib.serializeHistoryMessage(JSON.parse(line), 4 * i + j));
  return lib.historyToEntries(rows);
}

function mount(side: string, count: number) {
  const lib = require(join(dir, `${side}.cjs`));
  const view = lib.TranscriptView
    ? new lib.TranscriptView(document, { tile: "tile", scope: "main", lineage: "s" }) : undefined;
  const host = document.createElement("div");
  document.body.append(host);
  let failure: unknown;
  const root = createRoot(host, { onUncaughtError(error) { failure = error; } });
  const data: ChatEntry[] = [];
  for (let i = 0; i < count; i++) data.push(...fixtureTurn(lib, i));
  let entries = data;
  const port = { current: host };
  const draw = (streaming: boolean) => {
    flushSync(() => {
      const tree = createElement(lib.TooltipProvider, null,
        createElement(lib.TranscriptRenderer, { entries, streaming, currentSessionId: "s", view }));
      // The comparison commit may predate the view API.
      root.render(view ? createElement(Column, { useInteractions: lib.useTranscriptInteractions, view, port }, tree) : tree);
    });
    if (failure) throw failure;
  };
  draw(false);
  assert(host.textContent.includes(`Summary ${count - 1}`), host.textContent.slice(-180));
  const header = () => {
    const button = host.querySelector<HTMLButtonElement>('[data-testid="work-group"] > button');
    assert(button);
    return button;
  };
  const tool = () => {
    const button = host.querySelector<HTMLButtonElement>('[data-testid="tool-row-header"] > button');
    assert(button);
    return button;
  };
  const first = header();
  let lost = 0;
  let stolen = 0;
  let remounts = 0;
  let reducer: number[] = [];
  let commit: number[] = [];
  return {
    start() {
      reducer = [];
      commit = [];
      entries = [...data, { kind: "user", text: "continue", createdAt: 1800000000000 }];
      draw(true);
    },
    publish(key: string, index: number) {
      const start = performance.now();
      entries = lib[key](entries, "word ".repeat(index + 2));
      const reduced = performance.now();
      draw(true);
      const end = performance.now();
      const ms = end - start;
      if (index >= 0) {
        reducer.push(reduced - start);
        commit.push(end - reduced);
        if (!first.isConnected) remounts++;
      }
      return ms;
    },
    output() {
      return createHash("sha256").update(host.textContent).digest("hex");
    },
    expand() {
      flushSync(() => header().click());
      flushSync(() => tool().click());
    },
    reenter(measured: boolean) {
      const start = performance.now();
      flushSync(() => root.render(null));
      draw(false);
      const button = header();
      const groupLost = button.getAttribute("aria-expanded") !== "true";
      // Measure time to the same expanded output, counting manual repairs separately.
      if (groupLost) flushSync(() => button.click());
      const call = tool();
      const toolLost = call.getAttribute("aria-expanded") !== "true";
      if (toolLost) flushSync(() => call.click());
      if (measured && (groupLost || toolLost)) lost++;
      const ms = performance.now() - start;
      assert.equal(button.getAttribute("aria-expanded"), "true");
      assert.equal(call.getAttribute("aria-expanded"), "true");
      if (measured && document.activeElement !== owner) stolen++;
      return ms;
    },
    result() {
      const last = entries.at(-1);
      const published = last?.kind === "assistant" || last?.kind === "reasoning" ? [last.kind, last.text] : undefined;
      return { lost, stolen, remounts, output: this.output(), published,
        ...(reducer.length ? { reducer: stats(reducer), commit: stats(commit) } : {}) };
    },
    close() { root.unmount(); view?.release(); host.remove(); },
  };
}

const owner = document.createElement("button");
document.body.append(owner);
owner.focus();
const rows: { passed: boolean; [key: string]: unknown }[] = [];
const markdown = [
  "| Scenario | OS | Size | Base median / p90 | PR median / p90 | Speedup | Peak memory | Target | Result |",
  "|---|---|---|---|---|---|---|---|---|",
];
// Measure retained display state separately from the two mounted renderers.
// Stream the real fixture projection through a single view, opening every work
// group and call. No message, DOM tree or fixture array lives across turns.
const storage: { size: number; bytes: number; [key: string]: unknown }[] = [];
function measureStorage(size: number) {
  const lib = require(join(dir, "head.cjs"));
  const view = new lib.TranscriptView(document, { tile: "tile", scope: "main", lineage: "s" });
  const count = size * MIB / STRIDE;
  const collect = () => {
    assert(global.gc);
    global.gc();
    global.gc();
    return memory();
  };
  const empty = collect();
  for (let i = 0; i < count; i++) {
    const entries = fixtureTurn(lib, i);
    const id = lib.rowIdentity(entries[0], 0);
    const tool = entries.findIndex(entry => entry.kind === "tool_group");
    assert(tool > 0);
    const prompt = entries[0]?.kind === "user" ? entries[0].text : undefined;
    const work = lib.childControl(view, id, "work", 1, undefined, prompt);
    const call = lib.childControl(view, id, "tools", tool, entries[tool], prompt);
    for (const control of [work, call]) {
      view.toggle(control);
      assert.equal(view.mask(control), 1n);
    }
  }
  const beforeGC = memory();
  const retained = collect();
  const flags = view.retainedCount;
  view.release();
  const released = collect();
  // Subtract the warmed, released owner to exclude projection caches and JIT.
  // Typed array buffers are external to heapUsed and included exactly once.
  const buffers = retained.arrayBuffers - released.arrayBuffers;
  const bytes = retained.heapUsed - released.heapUsed + buffers;
  storage.push({ size, count, flags, attempted: count * 2, bytes, buffers, empty, beforeGC, retained, released });
  markdown.push(`| view state | ${process.platform} | ${size} MiB | n/a | n/a | n/a | ${bytes} B retained | ${flags} / ${count * 2} flags | measured |`);
}

const unavailable: { size: number; projectedHeap: number; heapLimit: number }[] = [];
let heapPerMiB = 0;
function measure(size: number, count: number, cases: string[]) {
  global.gc?.();
  const empty = memory();
  const sides = [mount("base", count), mount("head", count)];
  for (const scenario of cases) {
    const returning = scenario === "view-reentry";
    const trials = returning ? 1000 : options.trials;
    const samples: number[][] = [[], []];
    for (const side of sides) {
      if (returning) side.expand();
      else side.start();
    }
    for (let i = -1; i < trials; i++) {
      for (const j of i % 2 ? [1, 0] : [0, 1]) {
        const ms = returning ? sides[j].reenter(i >= 0) : sides[j].publish(scenario, i);
        if (i >= 0) samples[j].push(ms);
      }
    }
    const [base, head] = sides.map((side, i) => ({ ...side.result(), ...stats(samples[i]) }));
    assert.equal(base.output, head.output);
    assert.deepEqual(base.published, head.published);
    if (!returning) assert.equal(head.published?.[1], "word ".repeat(trials + 1));
    const beforeGC = memory();
    global.gc?.();
    const afterGC = memory();
    if (!returning) heapPerMiB = Math.max(heapPerMiB, (afterGC.heapUsed - empty.heapUsed) / size);
    const passed = returning ? !head.lost && !head.stolen : !head.remounts && head.p90 <= 1.1 * base.p90 && head.median < 20;
    rows.push({ scenario, size, trials, empty, base, head, beforeGC, afterGC, passed });
    const ms = (s: typeof base) => `${s.median.toFixed(2)} / ${s.p90.toFixed(2)} ms`;
    const label = returning ? scenario : `memo-full / ${scenario === "applyReasoningDelta" ? "reasoning" : "text"}`;
    const result = !passed ? "FAIL" : !returning && trials < 30 ? "diagnostic only" : "PASS";
    const columns = [label, process.platform, returning ? "1 turn" : `${size} MiB`, ms(base), ms(head),
      `${(base.median / head.median).toFixed(2)}x`, `${Math.round(afterGC.peakKiB / 1024)} MiB combined`,
      returning ? "zero loss or theft" : "median <20 ms, p90 <=110%, no remounts", result];
    markdown.push(`| ${columns.join(" | ")} |`);
  }
  for (const side of sides) side.close();
}

measure(STRIDE / MIB, 1, ["view-reentry"]);
const sizes: number[] = [...options.sizes].sort((a, b) => a - b);
// Calibrate the paired DOM footprint before attempting a large allocation.
if (sizes[0] > 100) measure(10, 10 * MIB / STRIDE, ["upsertStreamingAssistant", "applyReasoningDelta"]);
for (const size of sizes) {
  measureStorage(size);
  const heapLimit = getHeapStatistics().heap_size_limit;
  const projectedHeap = memory().heapUsed + size * heapPerMiB;
  if (projectedHeap > heapLimit) {
    unavailable.push({ size, projectedHeap, heapLimit });
    markdown.push(`| memo-full | ${process.platform} | ${size} MiB | n/a | n/a | n/a | n/a | n/a | paired DOM exceeds heap estimate |`);
    continue;
  }
  measure(size, size * MIB / STRIDE, ["upsertStreamingAssistant", "applyReasoningDelta"]);
}
window.close();
const table = markdown.join("\n");
if (options.json) console.log(JSON.stringify({ ...options, platform: process.platform, node: process.version,
  seed: 0, turnBytes: STRIDE, warmups: 1, rows, storage, unavailable, markdown: table }, null, 2));
else console.log(table);
if (rows.some(row => !row.passed)) process.exitCode = 1;
