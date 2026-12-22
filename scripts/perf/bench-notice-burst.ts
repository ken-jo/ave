import { deliverNotice } from "../../src/boot/desktop-loopback.js";
import { stats } from "./memory-bench-support.js";

const notices = Array.from({ length: 128 }, (_, i) => ({ kind: "system" as const, title: String(i), body: "Body" }));

async function burst() {
  let presented = 0;
  const service = { deliver: () => { presented++; return { accepted: true }; } };
  const start = performance.now();
  const receipts = notices.map(cue => deliverNotice(service, cue));
  await Promise.resolve();
  const waiting = notices.length - presented;
  await Promise.all(receipts);
  if (presented !== notices.length) throw new Error("Unexpected presentation count");
  return { ms: performance.now() - start, waiting };
}

await burst();
const samples = [];
for (let i = 0; i < 7; i++) samples.push(await burst());
const result = {
  notices: notices.length,
  ms: stats(samples.map(sample => sample.ms)),
  waitingAfterOneMicrotask: stats(samples.map(sample => sample.waiting)),
};
console.log(JSON.stringify(result, null, process.argv.includes("--json") ? 0 : 2));
