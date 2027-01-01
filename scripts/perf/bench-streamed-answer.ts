/**
 * What one drawn frame of a growing answer costs in the chat's AssistantCard, in jsdom (script time only, no layout).
 * bun scripts/perf/bench-streamed-answer.ts --json [--base=<checkout of the source to measure>]
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { arch, platform, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { AssistantCard as Card } from "../../src/ui/renderer/components/AssistantCard.js";
import { round, stats } from "./memory-bench-support.js";

if (process.versions.bun) {
  const run = spawnSync("node", ["--import", "tsx", ...process.argv.slice(1)], {
    stdio: "inherit", env: { ...process.env, NODE_ENV: "production" },
  });
  if (run.error) throw run.error;
  process.exit(run.status ?? 1);
}

const RUNS = 5;
const FRAMES = 16;
const FRAME_CHARS = 26;
// Longer than the card's own batch, so every measured draw is a published frame.
const FRAME_GAP_MS = 70;
const here = resolve(import.meta.dirname, "../..");
const source = resolve(process.argv.find((arg) => arg.startsWith("--base="))?.slice(7) ?? here);

function answer(chars: number, headings: boolean, links: boolean): string {
  let text = "";
  for (let i = 1; text.length < chars; i++) {
    if (headings) text += `## Step ${i}\n\n`;
    const file = links ? `[the loader](src/loader-${i}.ts)` : "the loader";
    text += `Part ${i} explains how ${file} reads **every** file twice and why the second read can go.\n\n`;
    text += "- first point about the cache\n- second point with `code`\n\n";
    if (links) text += `\`\`\`ts\nconst seen${i}: Map<string, number> = load<number>("a");\n\`\`\`\n\n`;
    text += "Nothing writes in between, so the result stays the same for every caller.\n\n";
  }
  return text.slice(0, chars);
}

async function loadCard(outfile: string) {
  const { build } = await import("esbuild");
  await build({
    stdin: {
      contents: `export { AssistantCard } from ${JSON.stringify(join(source, "src/ui/renderer/components/AssistantCard.tsx"))};
export { createElement } from "react"; export { createRoot } from "react-dom/client"; export { flushSync } from "react-dom";`,
      resolveDir: here,
    },
    outfile, bundle: true, platform: "node", format: "esm", jsx: "automatic", logLevel: "error",
    nodePaths: [join(here, "node_modules")], define: { "process.env.NODE_ENV": '"production"' },
    loader: { ".css": "empty", ".png": "dataurl", ".svg": "dataurl", ".woff2": "dataurl" },
    banner: { js: `import { createRequire as benchRequire } from "node:module"; const require = benchRequire(${JSON.stringify(join(here, "package.json"))});` },
  });
  return await import(pathToFileURL(outfile).href) as typeof import("react") & typeof import("react-dom")
    & typeof import("react-dom/client") & { AssistantCard: typeof Card };
}

const temp = mkdtempSync(join(tmpdir(), "streamed-answer-"));
try {
  const { window } = await import("./transcript-scale/dom.js");
  const host: HTMLElement = window.document.getElementById("root");
  const { AssistantCard, createElement, createRoot, flushSync } = await loadCard(join(temp, "card.mjs"));
  const pause = () => new Promise((done) => setTimeout(done, FRAME_GAP_MS));

  const measure = async (text: string) => {
    let root = createRoot(host);
    const draw = (shown: string, streaming: boolean) => {
      const start = performance.now();
      flushSync(() => root.render(createElement(AssistantCard, { entry: { kind: "assistant", text: shown, streaming } })));
      return performance.now() - start;
    };
    let total = 0;
    let longest = 0;
    for (let i = 1; i <= FRAMES; i++) {
      const end = Math.floor((text.length * i) / FRAMES);
      draw(text.slice(0, end - FRAME_CHARS), true);
      await pause();
      const ms = draw(text.slice(0, end), true);
      total += ms;
      longest = Math.max(longest, ms);
      await pause();
    }
    const finish = draw(text, false);
    const html = host.innerHTML;
    flushSync(() => root.unmount());
    root = createRoot(host);
    const open = draw(text, false);
    if (host.innerHTML !== html) throw new Error("the streamed answer differs from the finished one");
    flushSync(() => root.unmount());
    return { frame: total / FRAMES, longest, finish, open };
  };

  const cases = [];
  for (const kb of [5, 20, 40]) {
    for (const [headings, links] of [[false, false], [true, false], [false, true], [true, true]]) {
      const text = answer(kb * 1024, headings, links);
      await measure(text);
      const runs: Awaited<ReturnType<typeof measure>>[] = [];
      for (let i = 0; i < RUNS; i++) runs.push(await measure(text));
      const of = (key: keyof (typeof runs)[number]) => {
        const { median, p90 } = stats(runs.map((run) => run[key]));
        return { median: round(median), p90: round(p90) };
      };
      cases.push({ kb, headings, links, frameMs: of("frame"), longestFrameMs: of("longest"), finishMs: of("finish"), openMs: of("open") });
    }
  }
  const result = { platform: platform(), arch: arch(), runs: RUNS, frames: FRAMES, cases };
  console.log(JSON.stringify(result, null, process.argv.includes("--json") ? 0 : 2));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
process.exit(0);
