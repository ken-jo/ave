import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { ChatEntry } from "../../../src/lib/chat-stream-state.js";
import { MIB, STRIDE, turn } from "./fixture.js";

const require = createRequire(import.meta.url);
const [, , root, base, head, ...args] = process.argv;
const { window } = new (require("jsdom").JSDOM)("<body></body>", { pretendToBeVisual: true, url: "https://fixture.invalid" });
for (const key of ["window", "document", "HTMLElement", "SVGElement", "Element", "Node", "NodeFilter", "CustomEvent",
  "MutationObserver", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage",
  "DocumentFragment", "HTMLInputElement", "HTMLTextAreaElement"]) {
  Object.defineProperty(globalThis, key, { value: window[key], configurable: true });
}
class Observer {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.assign(window, { ResizeObserver: Observer, IntersectionObserver: Observer,
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
Object.assign(globalThis, { React: require("react"), ResizeObserver: Observer, IntersectionObserver: Observer });
const { createElement } = require("react");
const { createRoot } = require("react-dom/client");
const { flushSync } = require("react-dom");
const count = (args.includes("--smoke") ? 1 : 100) * MIB / STRIDE;
const pairs = 6;
const trials = 30;
function memory() {
  return { ...process.memoryUsage(), peakKiB: process.resourceUsage().maxRSS };
}
// This DOM has no layout engine. Give the production hook a nonzero viewport
// and variable sibling heights so measurement and bottom following participate
// in every window publish. These are deterministic layout inputs, not paints.
function addGeometry(host: HTMLElement) {
  const height = 720;
  let top = 0;
  const mounted = () => host.querySelector<HTMLElement>("[data-window-rows]");
  const sum = (nodes: HTMLCollection) => Array.from(nodes).reduce((total, node) => total + size(node as HTMLElement), 0);
  const size = (node: HTMLElement): number => {
    if (node === mounted()) return sum(node.children);
    if (node.hidden) return 0;
    if (node.style.height) return Number.parseFloat(node.style.height);
    const entry = node.getAttribute("data-chat-entry-index");
    return entry === null ? 50 : 90 + Number(entry) % 7 * 8;
  };
  const total = () => sum((mounted()?.parentElement ?? host).children);
  const bounds = (offset: number, size: number) => new window.DOMRect(0, offset, 900, size);
  Object.defineProperties(host, {
    clientHeight: { value: height }, clientWidth: { value: 900 },
    scrollTop: { get: () => top, set: (y: number) => { top = Math.max(0, Math.min(total() - height, y)); } },
    scrollHeight: { get: total },
  });
  const original = window.HTMLElement.prototype.getBoundingClientRect;
  window.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (this === host) return bounds(0, height);
    const rows = mounted();
    if (!rows || (this.parentElement !== rows && this.parentElement !== rows.parentElement)) return original.call(this);
    let y = -top;
    for (let node = this.previousElementSibling; node; node = node.previousElementSibling) y += size(node as HTMLElement);
    if (this.parentElement === rows) y += size(rows.previousElementSibling as HTMLElement);
    return bounds(y, size(this));
  };
  return () => { window.HTMLElement.prototype.getBoundingClientRect = original; };
}

function mount(side: string, windowed: boolean) {
  const lib = require(join(root, `${side}.cjs`));
  const view = new lib.TranscriptView(document, { tile: side, scope: "main", lineage: "s" });
  const release = view.attach();
  const host = document.createElement("div");
  document.body.append(host);
  const restore = windowed ? addGeometry(host) : undefined;
  const data: ChatEntry[] = [];
  for (let i = 0; i < count; i++) {
    const rows = turn(i).trim().split("\n").map((line, j) => lib.serializeHistoryMessage(JSON.parse(line), i * 4 + j));
    data.push(...lib.historyToEntries(rows));
  }
  let failure: unknown;
  const tree = createRoot(host, { onUncaughtError(error: unknown) { failure = error; } });
  const windowing = windowed ? { viewport: { current: host }, hidden: false } : undefined;
  data.push({ kind: "user", text: "continue", createdAt: 1800000000000 });
  let entries = data;
  function draw() {
    flushSync(() => tree.render(createElement(lib.TooltipProvider, null,
      createElement(lib.TranscriptRenderer, { view, entries, streaming: true, currentSessionId: "s", windowing }))));
    if (failure) throw failure;
  }
  draw();
  assert(host.textContent.includes(`Summary ${count - 1}`), host.textContent.slice(-120));
  // The final user entry is live. Switching from text to reasoning replaces
  // its placeholder, while the fixture's completed groups must keep identity.
  const completed = () => {
    const groups = new Map<number, Element>();
    for (const node of host.querySelectorAll('[data-testid="work-group"]')) {
      const index = node.previousElementSibling?.getAttribute("data-chat-entry-index");
      if (index != null && Number(index) < data.length - 1) groups.set(Number(index), node);
    }
    assert(windowed ? groups.size > 0 : groups.size === count);
    return groups;
  };
  let groups = completed();
  const first = groups.values().next().value;
  assert(first);
  function verify() {
    if (!windowed) {
      for (const group of groups.values()) assert(group.isConnected, "Completed group remounted");
      return;
    }
    const next = completed();
    let surviving = 0;
    for (const [address, node] of next) {
      if (!groups.has(address)) continue;
      surviving++;
      assert(groups.get(address) === node, "Surviving group remounted");
    }
    assert(surviving);
    groups = next;
  }
  if (windowed) assert(host.clientHeight && host.scrollTop > 0, "Viewport did not perform layout");
  const nodes = host.querySelectorAll("*").length;
  return {
    nodes,
    reset() { entries = data; draw(); },
    publish(key: string, i: number) {
      const start = performance.now();
      entries = lib[key](entries, `output${i}`);
      draw();
      const elapsed = performance.now() - start;
      if (windowed) verify();
      else assert(first.isConnected, "Unintended remount");
      return elapsed;
    },
    verify,
    close() { tree.unmount(); release(); host.remove(); restore?.(); },
  };
}
function stats(samples: number[]) {
  const sorted = samples.slice().sort((a, b) => a - b);
  return { median: (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2, p90: sorted[Math.ceil(sorted.length * 0.9) - 1] };
}
const rows = [];
const markdown = [
  "| Scenario | OS | Size | Base median / p90 | PR median / p90 | Speedup | Peak memory | Target | Result |",
  "|---|---|---|---|---|---|---|---|---|",
];
global.gc?.();
const empty = memory();
const liveMemory = [];
const measured = new Map<string, { nodes: number[]; samples: number[][][] }>();
// A mount is one paired experiment. Repeating several pairs on a single
// mount overweights its heap layout and collection history.
for (let pair = 0; pair < pairs; pair++) {
  const reverse = pair % 2 === 1;
  await new Promise(resolve => setImmediate(resolve));
  global.gc?.();
  // Balance mount order as well as trial order. Both full trees must have
  // the same warmup and lifetime before measuring reconciliation.
  const left = mount(reverse ? "head" : "base", false);
  const right = mount(reverse ? "base" : "head", false);
  const baseline = reverse ? right : left;
  const full = reverse ? left : right;
  // Measure the two full trees before allocating any window tree.
  let windowTree: ReturnType<typeof mount> | undefined;
  const beforeGC = memory();
  global.gc?.();
  liveMemory.push({ pair, reverse, beforeGC, afterGC: memory() });
  for (const windowed of [false, true]) {
    if (windowed) {
      windowTree = mount("head", true);
      global.gc?.();
    }
    const candidate = windowTree ?? full;
    for (const [scenario, key] of [["text", "upsertStreamingAssistant"], ["reasoning", "applyReasoningDelta"]]) {
      const name = (windowed ? "window-stream " : "memo-full ") + scenario;
      const record = measured.get(name) ?? { nodes: [baseline.nodes, candidate.nodes], samples: [] as number[][][] };
      measured.set(name, record);
      const sides = [baseline, candidate];
      const order = reverse ? [1, 0] : [0, 1];
      const times: number[][] = [[], []];
      for (const side of order) {
        sides[side].reset();
        for (let i = 0; i < 7; i++) sides[side].publish(key, i);
      }
      for (let i = 0; i < trials; i++) {
        for (const side of order) times[side].push(sides[side].publish(key, i + 7));
      }
      for (const side of sides) side.verify();
      record.samples.push(times);
    }
  }
  windowTree?.close();
  right.close();
  left.close();
  global.gc?.();
}
for (const [name, { nodes, samples }] of measured) {
    const windowed = name.startsWith("window");
    const metrics = [0, 1].map(side => {
      const runs = samples.map(pair => stats(pair[side]));
      return { median: stats(runs.map(run => run.median)).median, p90: stats(runs.map(run => run.p90)).median };
    });
    const [a, b] = metrics;
    const pre = memory();
    global.gc?.();
    const post = memory();
    const passed = windowed ? b.p90 <= 8 && nodes[1] < nodes[0] : b.p90 <= a.p90 * 1.1 && b.median < 20;
    rows.push({ name, metrics, passed, pre, post, samples, nodes });
    const ms = (x: typeof a) => `${x.median.toFixed(2)} / ${x.p90.toFixed(2)} ms`;
    markdown.push(`| ${[name, process.platform, `${count * STRIDE / MIB} MiB`, ms(a), ms(b),
      `${(a.median / b.median).toFixed(2)}x`, `${Math.ceil(post.peakKiB / 1024)} MiB combined`,
      windowed ? "p90 <=8 ms, fewer nodes" : "p90 <=110%, median <20 ms", passed ? "PASS" : "FAIL"].join(" | ")} |`);
}
window.close();
console.log(JSON.stringify({ base, head, liveMemory, empty, seed: 0, turnBytes: STRIDE, pairs, trials, warmups: 7, viewport: { width: 900, height: 720 }, rows, markdown }));
if (!rows.every(row => row.passed)) process.exitCode = 1;
