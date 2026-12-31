/**
 * After building Ave, run: node --import tsx scripts/perf/bench-desktop-interaction.mjs
 * Run once to warm up and alternate builds for at least seven measured runs.
 * Use the final JSON line (the Electron fixture also prints diagnostics).
 *
 * Complements bench-main-blocking.ts with the real desktop and a paced local
 * stream. Window moves exercise native repositioning without grabbing the OS
 * pointer. Frame timings denote animation callbacks, not physical presentation.
 * M3 uses paired, alternating IPC probes. Until core moves to its own process,
 * M1 and M5 share one histogram, including the main thread's other work.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  buildLlmSettings, builtMainExists, launchSeededElectron, setWindowSize, teardownSeededElectron,
} from "../../test/e2e/ui/seeded-electron.ts";

const model = "scripted-e2e-model";
const question = "Stream the numbered paragraphs in the interaction benchmark";
const marker = "LatencySample";
const count = 60;

function stats(samples) {
  if (!samples.length) return { count: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = p => +sorted[Math.ceil(sorted.length * p) - 1].toFixed(2);
  return {
    count: sorted.length, p50: percentile(.5), p95: percentile(.95), max: percentile(1),
    atLeast50: sorted.filter(ms => ms >= 50).length,
  };
}

async function readTurnTrace(userDataDir) {
  const file = join(userDataDir, "perf-trace", "event-loop-main.jsonl");
  // Turn settlement queues an asynchronous append. Never parse an incomplete line.
  const until = performance.now() + 5_000;
  while (performance.now() < until) {
    const text = await readFile(file, "utf8").catch(error => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    if (text.endsWith("\n")) {
      const trace = JSON.parse(text);
      assert.equal(trace.process, "main");
      assert.equal(trace.label, "turn-1");
      assert.ok(trace.samples > 0, "empty event-loop histogram");
      const { process, runtime, resolutionMs, durationMs, samples, p50Ms, p99Ms, maxMs } = trace;
      return { scope: "main+core", process, runtime, resolutionMs, durationMs, samples, p50Ms, p99Ms, maxMs };
    }
    await delay(25);
  }
  throw new Error("Missing completed turn trace (AVE_PERF_TRACE=1)");
}

async function startProvider() {
  let turns = 0;
  const server = createServer(async (req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ object: "list", data: [{ id: model, object: "model" }] }));
    }
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts).toString("utf8"));
    const turn = body.tools?.length && JSON.stringify(body.messages).includes(question);
    if (turn) turns++;
    if (!body.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }));
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const send = (delta, finish = null) => res.write(`data: ${JSON.stringify({
      id: "bench", object: "chat.completion.chunk", created: 0, model, choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`);
    send({ role: "assistant" });
    if (turn) {
      for (let i = 0; i < count; i++) {
        if (res.destroyed) return;
        send({ content: `${marker + i} keeps the response active while editing a draft.\n\n` });
        await delay(65);
      }
    } else {
      send({ content: "ok" });
    }
    send({}, "stop");
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    turns: () => turns,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

// Timestamp the existing main → renderer send in the disposable app. The
// transport may batch several chunks, so correlate by marker, not send count.
function watchWindow(win, prefix) {
  const sent = {};
  const contents = win.webContents;
  const send = contents.send;
  contents.send = function (channel, ...args) {
    if (channel === "ave:chat:stream" && args[0]?.type === "text_delta") {
      const now = performance.timeOrigin + performance.now();
      for (const match of args[0].text.matchAll(new RegExp(`${prefix}(\\d+) `, "g"))) sent[match[1]] = now;
    }
    return send.call(this, channel, ...args);
  };
  const [x, y] = win.getPosition();
  const moves = [];
  let timer;
  let last;
  win.startBenchMoves = () => {
    last = performance.now();
    timer = setInterval(() => {
      const now = performance.now();
      moves.push(now - last);
      last = now;
      win.setPosition(x + 2 * Math.abs((moves.length % 24) - 12), y);
    }, 16);
  };
  win.stopBench = () => {
    clearInterval(timer);
    contents.send = send;
    win.setPosition(x, y);
    return { sent, moves };
  };
}

function watchPage(prefix) {
  const now = () => performance.timeOrigin + performance.now();
  const keys = [], slowKeys = [], frames = [], ipc = [], core = [], list = [];
  const received = {}, dom = {}, frame = {};
  const api = window.aveApi;
  let entered;
  let last;
  let running = true;
  let updated = false;
  const observer = new PerformanceObserver(records => {
    for (const event of records.getEntries()) if (event.name === "keydown") slowKeys.push(event.duration);
  });
  observer.observe({ type: "event", durationThreshold: 16 });
  document.addEventListener("keydown", event => {
    if (event.key === "Enter") entered = performance.timeOrigin + event.timeStamp;
    if (event.key === "x") requestAnimationFrame(() => keys.push(performance.now() - event.timeStamp));
  }, true);
  const unsubscribe = api.onChatStream(event => {
    if (event.type === "done") window.benchFinished = !event.interrupted;
    if (event.type !== "text_delta") return;
    for (const match of event.text.matchAll(new RegExp(`${prefix}(\\d+) `, "g"))) {
      received[match[1]] = now();
      updated = true;
    }
  });
  const changes = new MutationObserver(() => {
    if (!updated) return;
    const text = [...document.querySelectorAll('[data-testid="assistant-message-body"]')].at(-1)?.textContent;
    if (!text) return;
    for (const match of text.matchAll(new RegExp(`${prefix}(\\d+) `, "g"))) {
      const index = match[1];
      if (dom[index] !== undefined) continue;
      dom[index] = now();
      requestAnimationFrame(() => { frame[index] = now(); });
    }
    updated = Object.keys(received).length !== Object.keys(dom).length;
  });
  changes.observe(document.body, { childList: true, subtree: true, characterData: true });
  const tick = () => {
    const time = performance.now();
    if (last !== undefined) frames.push(time - last);
    last = time;
    if (running) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  window.benchIpc = async () => {
    const probes = [[api.dev.perfNoop, ipc], [api.dev.perfCoreNoop, core]];
    for (let i = 0; i < 30; i++) {
      for (const [call, series] of probes) {
        const start = performance.now();
        if (!(await call()).ok) throw new Error("E2E IPC refused");
        series.push(performance.now() - start);
      }
      probes.reverse();
      const begin = performance.now();
      if (!(await api.chatSessions()).sessions.length) throw new Error("Seeded session absent");
      list.push(performance.now() - begin);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };
  window.benchPage = () => {
    running = false;
    unsubscribe();
    changes.disconnect();
    observer.disconnect();
    return { entered, received, dom, frame, keys, slowKeys, frames, ipc, core, list };
  };
}

async function measure({ app, page, userDataDir }) {
  await setWindowSize(app, 920, 700, page);
  const field = page.getByTestId("composer-textarea").first();
  await field.fill(question);
  const win = await app.browserWindow(page);
  await win.evaluate(watchWindow, marker);
  await page.evaluate(watchPage, marker);
  await field.press("Enter");
  const body = page.getByTestId("assistant-message-body").last();
  await body.filter({ hasText: `${marker}0 ` }).waitFor({ timeout: 20_000 });
  await field.focus();
  await win.evaluate(w => w.startBenchMoves());
  await Promise.all([
    page.evaluate(() => window.benchIpc()),
    page.keyboard.type("x".repeat(30), { delay: 55 }),
  ]);
  assert.equal(await field.inputValue(), "x".repeat(30), "streaming lost draft input");
  assert.ok(!(await body.textContent()).includes(`${marker + (count - 1)} `), "stream ended before probe");
  await body.filter({ hasText: `${marker + (count - 1)} ` }).waitFor({ timeout: 12_000 });
  await page.waitForFunction(() => window.benchFinished === true, undefined, { timeout: 10_000 });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const result = await page.evaluate(() => window.benchPage());
  const { sent, moves } = await win.evaluate(w => w.stopBench());
  await win.dispose();
  assert.equal(result.keys.length, 30);
  assert.equal(result.ipc.length, 30);
  assert.equal(result.core.length, 30);
  for (const series of [sent, result.received, result.dom, result.frame]) {
    assert.equal(Object.keys(series).length, count, "missing delta timing");
  }
  const fromSend = series => stats(Object.keys(sent).map(key => series[key] - sent[key]));
  return {
    units: "ms",
    keyToFrame: stats(result.keys), keyEventTimingIncludingEnterAtLeast16: stats(result.slowKeys),
    frameGap: stats(result.frames), windowMoveInterval: stats(moves),
    ipcNoop: stats(result.ipc), ipcCoreNoop: stats(result.core), ipcThreadList: stats(result.list),
    ipcCoreMinusMain: stats(result.core.map((ms, i) => ms - result.ipc[i])),
    eventLoop: await readTurnTrace(userDataDir),
    enterToFirstSend: +(sent[0] - result.entered).toFixed(2),
    firstSendToFrame: +(result.frame[0] - sent[0]).toFixed(2),
    sendToRenderer: fromSend(result.received), sendToDom: fromSend(result.dom), sendToFrame: fromSend(result.frame),
  };
}

assert.ok(builtMainExists(), "build Ave before running this benchmark");
const provider = await startProvider();
let result;
try {
  const settings = buildLlmSettings("openai-compatible", model);
  settings.llm.vendors["openai-compatible"].baseUrl = provider.baseUrl;
  const ctx = await launchSeededElectron({
    settings, seedApiKey: true,
    launchArgs: ["--disable-renderer-backgrounding", "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows"],
    launchEnv: { AVE_BACKGROUND_WINDOWS: "1", AVE_NATIVE_FIXTURE_MODE: "background", AVE_PERF_TRACE: "1" },
    historyRows: [{ role: "user", content: "Ready?" }, { role: "assistant", content: "Ready." }],
  });
  try {
    result = await measure(ctx);
    assert.equal(provider.turns(), 1);
  } finally {
    await teardownSeededElectron(ctx);
  }
} finally {
  provider.close();
}
console.log(JSON.stringify(result));
