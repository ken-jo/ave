import { stats } from "./memory-bench-support.js";
const { stripMarkdown } = await import("../../src/shared/strip-markdown.js");

const { mock } = await import("bun:test" as string);
let parsedUnits = 0;
mock.module("../../src/shared/strip-markdown.js", () => ({
  stripMarkdown(text: string) {
    parsedUnits += text.length;
    return stripMarkdown(text);
  },
}));

const { deliverNotice } = await import("../../src/boot/desktop-loopback.js");
const { notificationBodyPreview } = await import("../../src/shared/notification-preview.js");
const body = "[".repeat(50_000);
const cue = { kind: "turn-end" as const, title: "Done", body };

async function measure(run: () => Promise<unknown> | string) {
  await run();
  const ms: number[] = [];
  const units: number[] = [];
  for (let i = 0; i < 7; i++) {
    parsedUnits = 0;
    const start = performance.now();
    await run();
    ms.push(performance.now() - start);
    units.push(parsedUnits);
  }
  return { ms: stats(ms), parsedUnits: stats(units) };
}

const rejected = await measure(() => deliverNotice({ deliver: () => ({ accepted: false }) }, cue));
const preview = await measure(() => notificationBodyPreview(body));
console.log(JSON.stringify({ rejected, preview }, null, process.argv.includes("--json") ? 0 : 2));
