/** Measure the shipped example when navigation fails and the previous page is still readable. */
import { runBrowserCodeInSandbox } from "../../src/main/browser/browser-code-sandbox.js";
import { BROWSER_CODE_MULTI_PAGE_EXAMPLE } from "../../src/tools/browser-code-catalog.js";

const CODE = `const tabId = 'tab-1';\n${BROWSER_CODE_MULTI_PAGE_EXAMPLE}`;
const FAILURE = "Page unavailable";
const RUNS = 100;

async function sample() {
  let calls = 0;
  let stopped = 0;
  const start = performance.now();
  for (let i = 0; i < RUNS; i++) {
    try {
      await runBrowserCodeInSandbox(CODE, async method => {
        calls++;
        if (method !== "navigate" && method !== "eval") throw new Error(`Unexpected call: ${method}`);
        const ok = method === "eval";
        const body = ok ? '{"amounts":["1,200"],"next":null}' : FAILURE;
        return { ok: true, result: { ok, isError: !ok, header: {}, body, raw: "", hasImage: false } };
      });
    } catch (error) {
      if (!(error instanceof Error) || error.message !== `Error: ${FAILURE}`) throw error;
      stopped++;
    }
  }
  return { ms: performance.now() - start, calls, stopped };
}

// Fixed inputs, no randomness. Discard the warm-up and use nearest-rank percentiles.
await sample();
const samples = [];
for (let i = 0; i < 11; i++) samples.push(await sample());
samples.sort((a, b) => a.ms - b.ms);
const result = { runsPerSample: RUNS, median: samples[5], p90: samples[9] };
console.log(JSON.stringify(result, null, process.argv.includes("--json") ? 0 : 2));
