import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { createReadStream, writeFileSync } from "node:fs";
import { join } from "node:path";
import { serialize } from "node:v8";
import { setTimeout as delay } from "node:timers/promises";
import type { PageChange, TranscriptPages } from "../../../src/shared/transcript-pages.js";
import { generate, MIB, SESSION_ID, sessionPath, STRIDE } from "./fixture.js";
import type { PageResult } from "./page-results.js";

const [home, size, iterations, mode] = process.argv.slice(2);
const sizeMiB = Number(size);
generate(home, sizeMiB);
const hash = createHash("sha256");
for await (const bytes of createReadStream(sessionPath(home))) hash.update(bytes);
const report: PageResult = { sizeMiB, digest: hash.digest("hex"), status: "unavailable" };

if (mode === "measure") {
  process.env.AVE_TRANSCRIPT_INDEX = process.env.AVE_TRANSCRIPT_PAGES = "1";
  const { SessionRepository } = await import("../../../src/memory/session-repository.js");
  const { TranscriptPageService } = await import("../../../src/ipc/transcript-page-service.js");
  const { projectPage } = await import("../../../src/memory/transcript-page-reader.js");
  const { TranscriptStore } = await import("../../../src/ui/renderer/state/transcript-store.js");
  const repository = new SessionRepository({ aveDir: home });
  let reads = 0, envelope = 0, firstByteMs = 0, verifyMs = 0, started = 0;
  const service = new TranscriptPageService((...args) => {
    reads++;
    const start = performance.now();
    const result = projectPage(...args);
    verifyMs = performance.now() - start;
    return result;
  });
  const clients = Array.from({ length: 4 }, () => {
    const document = {} as Document;
    const listeners = new Set<(event: PageChange) => void>();
    const owner = {
      document: new AbortController().signal, group: "main", current: () => true,
      admit: () => ({ repository, active: false }),
      notify: (event: PageChange) => { for (const fn of listeners) fn(event); },
    };
    function invoke<K extends Exclude<keyof TranscriptPages, "onChanged">>(action: K) {
      return (async (value: unknown) => {
        const reply = await service.dispatch(owner, action, structuredClone(value));
        if (reply instanceof Uint8Array) {
          firstByteMs = performance.now() - started;
          envelope = Math.max(envelope, serialize(reply).byteLength);
        }
        return structuredClone(reply);
      }) as TranscriptPages[K];
    }
    const api: TranscriptPages = {
      open: invoke("open"), read: invoke("read"), close: invoke("close"), locate: invoke("locate"),
      ack: invoke("ack"), cancel: invoke("cancel"),
      onChanged(handler) { listeners.add(handler); return () => listeners.delete(handler); },
    };
    return () => new TranscriptStore(api, document, () => {});
  });
  global.gc?.();
  report.baselineMiB = process.memoryUsage().rss / MIB;
  report.trials = [];
  try {
    for (let i = -1; i < Number(iterations); i++) {
      const views = clients.map(create => create());
      const open = performance.now();
      const leases = await Promise.all(views.map(view => view.open({ sessionId: SESSION_ID, surface: { kind: "saved" } })));
      const openMs = performance.now() - open;
      for (const lease of leases) assert("handle" in lease, JSON.stringify(lease));
      if (i === -1) report.coldOpenMs = openMs;
      envelope = 0;
      started = performance.now();
      const page = await views[0].read({ direction: "latest" });
      const receiveMs = performance.now() - started;
      const timing = { firstByteMs, verifyMs };
      assert("entries" in page, JSON.stringify("error" in page ? page : {}));
      assert.equal(page.end, sizeMiB * MIB / STRIDE * 4);
      assert.equal(page.entries.length, 64);
      const last = page.entries.at(-1);
      assert(last?.kind === "message" && last.message.content.includes(`Summary ${page.end / 4 - 1}`));
      const repeat = performance.now();
      const hit = await views[0].read({ direction: "latest" });
      const repeatMs = performance.now() - repeat;
      assert("entries" in hit && hit.entries === page.entries);
      const locations = await Promise.all(views.map(view => view.locate({ kind: "user", rank: 1 })));
      reads = 0;
      const copies = await Promise.all(views.map((view, j) => {
        const location = locations[j];
        assert("cursor" in location);
        return view.read({ direction: "around", cursor: location.cursor });
      }));
      for (const copy of copies) assert("entries" in copy && copy.start === 4);
      for (const view of views) view.close();
      const memory = process.memoryUsage();
      global.gc?.();
      const trial = { openMs, receiveMs, repeatMs, ...timing, reads, envelope,
        peakMiB: process.resourceUsage().maxRSS / 1024, externalMiB: memory.external / MIB,
        heapMiB: memory.heapUsed / MIB, postGcMiB: process.memoryUsage().heapUsed / MIB };
      if (i < 0) report.warmup = trial;
      else report.trials.push(trial);
    }
    if (Number(iterations) >= 30) {
      // Exercise actual cursor crossings at a 60 Hz input cadence, independently of display refresh.
      const client = clients[0]();
      const lease = await client.open({ sessionId: SESSION_ID, surface: { kind: "saved" } });
      assert("handle" in lease);
      let current = await client.read({ direction: "latest" });
      let frames = 0, crossings = 0, reversals = 0;
      const start = performance.now();
      while (performance.now() - start < 30000) {
        await delay(Math.max(0, start + (frames + 1) * 1000 / 60 - performance.now()));
        frames++;
        if (frames % 15) continue;
        assert("entries" in current);
        if (crossings && crossings % 8 === 0) reversals++;
        const direction = reversals % 2 ? "after" : "before";
        const cursor = current[direction];
        assert(cursor);
        const next = await client.read({ direction, cursor });
        assert("entries" in next);
        assert(direction === "after" ? current.end === next.start : current.start === next.end);
        client.release(current);
        current = next;
        crossings++;
      }
      assert(reversals > 0);
      report.traversal = { durationMs: performance.now() - start, frames, crossings, reversals, maxEnvelope: envelope };
      client.close();
    }
    report.status = "ok";
  } finally {
    service.invalidate();
    repository.closeSearchIndex();
  }
}
writeFileSync(join(home, "pages.json"), JSON.stringify(report));
