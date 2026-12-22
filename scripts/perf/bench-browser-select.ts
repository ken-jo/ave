// Run with --json. Add --base=<source tree> for alternating pairs and --live for a local headless browser.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { snapshot, type ActionTarget, type CdpSession } from "../../src/main/browser/browser-actions.js";
import { BrowserRefTable } from "../../src/main/browser/browser-snapshot.js";

const COUNT = 12;
const WARMUPS = 1;
const ITERATIONS = 9;
const LATENCY_MS = 2;
// Fixed inputs with no random draws. Include disabled options and unique values to detect misbinding.
const controls = Array.from({ length: COUNT }, (_, i) => ({
  nodeId: String(i + 1), backendDOMNodeId: i + 1, parentId: "root",
  role: { value: "combobox" }, name: { value: `Choice ${i + 1}` },
}));
const nodes = [{ nodeId: "root", role: { value: "RootWebArea" }, childIds: controls.map(c => c.nodeId) }, ...controls];

const simulatedSend: CdpSession["send"] = async (method, params) => {
  await delay(LATENCY_MS);
  switch (method) {
    case "Page.getFrameTree": return { frameTree: { frame: { id: "main", loaderId: "doc", url: "about:blank" } } };
    case "Accessibility.getFullAXTree": return { nodes };
    case "Page.createIsolatedWorld": return { executionContextId: 1 };
    case "DOM.resolveNode": return { object: { objectId: String(params?.backendNodeId) } };
    case "Runtime.callFunctionOn": return { result: { value: { selected: 0, options: [
      { value: String(params?.objectId), label: "One", disabled: false },
      { value: "other", label: "Two", disabled: true },
    ] } } };
    case "Runtime.releaseObject": return {};
    default: throw new Error(`Unexpected method ${method}`);
  }
};

function unexpected(): never { throw new Error("Unexpected snapshot effect"); }

async function sample(read: typeof snapshot, send: CdpSession["send"]) {
  let requests = 0;
  const target: ActionTarget = {
    tabId: "fixture", title: () => "Form", url: () => "about:blank", signal: new AbortController().signal,
    press: unexpected, injectInput: unexpected, pointerInput: unexpected, wheelInput: unexpected,
    focusPage: unexpected, releaseFocus: unexpected,
    cdp: { onEvent: unexpected, send(method, params) {
      if (method !== "Page.getFrameTree" && method !== "Accessibility.getFullAXTree") requests++;
      return send(method, params);
    } },
  };
  const refs = new BrowserRefTable();
  const start = performance.now();
  const shot = await read(target, {}, refs);
  const ms = performance.now() - start;
  assert.equal(shot.text.match(/options=/g)?.length, COUNT);
  return { ms, requests, reply: JSON.stringify(shot) };
}

async function measure(send: CdpSession["send"]) {
  const base = process.argv.find(arg => arg.startsWith("--base="))?.slice(7);
  const variants = new Map<string, typeof snapshot>();
  if (base) variants.set("base", (await import(pathToFileURL(resolve(base, "src/main/browser/browser-actions.ts")).href)).snapshot);
  variants.set("current", snapshot);
  const rows = new Map<string, Array<{ ms: number; requests: number }>>();
  let expected: string | undefined;
  for (let i = -WARMUPS; i < ITERATIONS; i++) {
    const order = [...variants];
    if (i % 2) order.reverse();
    for (const [name, read] of order) {
      const { ms, requests, reply } = await sample(read, send);
      expected ??= reply;
      assert.equal(reply, expected);
      if (i < 0) continue;
      const samples = rows.get(name) ?? [];
      samples.push({ ms, requests });
      rows.set(name, samples);
    }
  }
  assert.ok(expected);
  const metrics = Object.fromEntries([...rows].map(([name, samples]) => {
    const sorted = samples.map(s => s.ms).sort((a, b) => a - b);
    assert.ok(samples[0]);
    const requests = samples[0].requests;
    assert.ok(samples.every(s => s.requests === requests));
    return [name, { medianMs: sorted[Math.floor(ITERATIONS / 2)], p90Ms: sorted[Math.ceil(ITERATIONS * 0.9) - 1],
      selectRequests: requests, samplesMs: samples.map(s => s.ms) }];
  }));
  console.log(JSON.stringify({ iterations: ITERATIONS, warmups: WARMUPS, bytes: Buffer.byteLength(expected),
    sha256: createHash("sha256").update(expected).digest("hex"), metrics }, null, process.argv.includes("--json") ? 0 : 2));
}

if (process.argv.includes("--live")) {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ channel: "chrome", headless: true, chromiumSandbox: true });
  try {
    const page = await browser.newPage();
    await page.setContent(controls.map(c => `<select aria-label="${c.name.value}"><option value="${c.nodeId}">One</option><option disabled value="other">Two</option></select>`).join(""));
    const session = await page.context().newCDPSession(page);
    await session.send("DOM.enable");
    await session.send("Accessibility.enable");
    await session.send("Page.enable");
    console.error(browser.version());
    await measure(session.send.bind(session) as CdpSession["send"]);
  } finally {
    await browser.close();
  }
} else {
  await measure(simulatedSend);
}
