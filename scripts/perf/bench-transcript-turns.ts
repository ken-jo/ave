// bun scripts/perf/bench-transcript-turns.ts --json
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { GenericMessage } from "../../src/engine/llm/types.js";
import type { ChatEntry } from "../../src/lib/chat-stream-state.js";

// Use the production renderer and the same DOM implementation as the renderer tests.
if (process.versions.bun) {
  const child = spawnSync("node", ["--import", "tsx", fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    stdio: "inherit", env: { ...process.env, NODE_ENV: "production" },
  });
  if (child.error) throw child.error;
  process.exit(child.status ?? 1);
}

const { JSDOM } = createRequire(import.meta.url)("jsdom");
const { window } = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true, url: "https://fixture.invalid" });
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
Object.assign(globalThis, { ResizeObserver: Observer, IntersectionObserver: Observer });
const React = await import("react");
Object.assign(globalThis, { React });
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { TranscriptView } = await import("../../src/ui/renderer/state/transcript-view.js");
const { TranscriptRenderer } = await import("../../src/ui/renderer/components/TranscriptRenderer.js");
const { TooltipProvider } = await import("../../src/components/ui/tooltip.js");
const { historyToEntries } = await import("../../src/ui/renderer/utils/history.js");
const { serializeHistoryMessage } = await import("../../src/shared/chat-history.js");
const { upsertStreamingAssistant, applyReasoningDelta } = await import("../../src/lib/chat-stream-state.js");

// Sequential ids from a fixed seed. Each completed turn includes a collapsed tool round and a final answer.
const seed = 0;
const rows: GenericMessage[] = [];
for (let i = seed; i < seed + 500; i++) {
  const id = `old${i}`;
  rows.push(
    { role: "user", content: `Check project module ${i} for changes. ${"Read the configuration and review its dependencies. ".repeat(2)}` },
    { role: "assistant", content: "I will read the current source and check its dependencies.",
      toolCalls: [{ name: "read_file", id, input: { path: `module${i}.ts` } }] },
    { role: "tool_result", toolUseId: id, toolName: "read_file", content: "export const build = (config) => normalize(config);\n".repeat(15) + i },
    { role: "assistant", content: `The configuration passed review for module ${i}. ${"Keep the existing interfaces and configuration unchanged. ".repeat(3)}` },
  );
}
const base = historyToEntries(rows.map(serializeHistoryMessage));
for (const [i, entry] of base.entries()) if (entry.kind === "user") entry.messageId = String(i);
base.push({ kind: "user", text: "Review module changes", createdAt: 1_700_000_000_000 });
let completedRenders = 0;
const countTurn = () => { completedRenders++; return null; };
const view = new TranscriptView(document, { tile: "main", scope: "main", lineage: "s1" });
const root = createRoot(window.document.getElementById("root"), { onUncaughtError(error) { throw error; } });
const render = (entries: ChatEntry[]) => flushSync(() => root.render(React.createElement(TooltipProvider, null,
  React.createElement(TranscriptRenderer, { view, entries, streaming: true, currentSessionId: "s1", renderAfterUserMessage: countTurn }))));
render(base);
if (completedRenders !== 500) throw new Error("Expected 500 completed turns at mount");
const warmup = 3;
const iterations = 15;
function measure(update: (entries: ChatEntry[], text: string) => ChatEntry[]) {
  let entries = base;
  const times: number[] = [];
  const renders: number[] = [];
  for (let i = 0; i < iterations + warmup; i++) {
    completedRenders = 0;
    const start = performance.now();
    entries = update(entries, `next output ${i}`);
    render(entries);
    const elapsed = performance.now() - start;
    if (i >= warmup) {
      times.push(elapsed);
      renders.push(completedRenders);
    }
  }
  if (entries.at(-1)?.kind === "user") throw new Error("Missing streaming update");
  return { ms: stats(times), completedRenders: stats(renders), textLength: document.body.textContent.length };
}
function stats(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  return { median: sorted[Math.floor(samples.length / 2)], p90: sorted[Math.ceil(samples.length * 0.9) - 1], samples };
}
const text = measure(upsertStreamingAssistant);
render(base);
const reasoning = measure(applyReasoningDelta);
root.unmount();
view.release();
window.close();
const result = { host: [process.platform, process.arch, process.version], seed, messages: rows.length, warmup, iterations, text, reasoning };
console.log(JSON.stringify(result, null, process.argv.includes("--json") ? undefined : 2));
