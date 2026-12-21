import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { build } from "esbuild";
import { chromium, type Browser, type CDPSession, type Page } from "playwright";
import { MIB } from "./fixture.js";
import type { probe } from "./renderer.js";
import { ITERATIONS, summarize } from "./results.js";

declare global {
  interface Window { transcriptProbe: typeof probe }
}

async function buildRenderer(dir: string) {
  const css = join(dir, "styles.css");
  const script = join(dir, "renderer.js");
  if (!existsSync(css)) {
    execFileSync(join(process.cwd(), "node_modules/.bin/tailwindcss"), ["--input", "src/styles.css", "--output", css, "--minify"]);
  }
  if (!existsSync(script)) {
    await build({
      entryPoints: [join(import.meta.dirname, "renderer.tsx")], outfile: script, bundle: true, platform: "browser",
      jsx: "automatic", minify: true, define: { "process.env.NODE_ENV": '"production"' }, target: "chrome120",
    });
  }
  const html = `<!DOCTYPE html><html><head><style>${readFileSync(css, "utf8")}</style></head>
    <body style="display:flex;height:720px;width:1280px;margin:0"></body></html>`;
  return { html, script };
}

async function measurePage(page: Page, session: CDPSession, tiles: number) {
  const cdp = await page.context().newCDPSession(page);
  async function heap() {
    await cdp.send("HeapProfiler.collectGarbage");
    return (await cdp.send("Runtime.getHeapUsage")).usedSize / MIB;
  }
  const { processInfo } = await session.send("SystemInfo.getProcessInfo");
  const pids = processInfo.filter(p => p.type === "renderer").map(p => p.id);
  if (!pids.length) throw new Error("No renderer process");
  let peakRssMiB = 0;
  let samplingError: unknown;
  function sample() {
    try {
      const raw = execFileSync("ps", ["-o", "rss=", "-p", pids.join(",")], { encoding: "utf8" });
      const rss = Math.max(...raw.trim().split(/\s+/).map(value => Number(value) / 1024));
      if (!(rss > 0)) throw new Error("Missing renderer RSS");
      peakRssMiB = Math.max(peakRssMiB, rss);
    } catch (error) {
      samplingError = error;
    }
  }
  const empty = await heap();
  await page.evaluate(count => window.transcriptProbe.prepare(count), tiles);
  const receivedMiB = await heap();
  sample();
  const timer = setInterval(sample, 150);
  try {
    const mount = await page.evaluate(() => window.transcriptProbe.mount());
    const heapMiB = await heap();
    const frameMs = await page.evaluate(() => window.transcriptProbe.scrollFrames());
    const publish = await page.evaluate(n => window.transcriptProbe.publish(n), ITERATIONS);
    sample();
    if (samplingError) throw samplingError;
    return { ...mount, receivedMiB, heapMiB, heapDeltaMiB: heapMiB - empty, peakRssMiB, frameMs, ...publish };
  } finally {
    clearInterval(timer);
  }
}

export async function measureBrowser(home: string, dir: string, tiles: number) {
  const { html, script } = await buildRenderer(dir);
  const server = createServer((request, response) => {
    if (request.url === "/") {
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end(html);
    } else if (request.url === "/data") {
      response.writeHead(200, { "Content-Type": "application/json" });
      createReadStream(join(home, "response.json")).on("error", () => response.destroy()).pipe(response);
    } else {
      response.writeHead(404).end();
    }
  });
  let browser: Browser | undefined;
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing loopback address");
    browser = await chromium.launch({
      channel: "chrome", headless: true, chromiumSandbox: true,
      args: ["--disable-background-networking", "--disable-sync", "--no-first-run", "--disable-extensions", "--disable-default-apps", "--disable-component-update"],
    });
    const session = await browser.newBrowserCDPSession();
    const samples = [];
    for (let i = -1; i < ITERATIONS; i++) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
      try {
        await page.goto(`http://127.0.0.1:${address.port}/`);
        await page.addScriptTag({ path: script });
        samples.push(await measurePage(page, session, tiles));
        console.error(`  ${tiles} tile(s), sample ${i + 1}/${ITERATIONS}`);
      } finally {
        await page.close();
      }
    }
    return { ...summarize(samples), browser: browser.version() };
  } finally {
    server.close();
    await browser?.close();
  }
}
