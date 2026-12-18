import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

function measure(path) {
  const config = JSON.parse(readFileSync(path, "utf8"));
  const stats = config.children?.find((child) => child.name === "renderer") ?? config;
  assert.equal(stats.name, "renderer", "renderer build statistics are required");
  assert.equal(stats.errorsCount, 0, "renderer must compile");
  const initial = stats.entrypoints?.renderer?.assets;
  assert(Array.isArray(initial) && initial.length > 0, "renderer entrypoint bytes are required");
  const initialJs = initial.filter(({ name }) => name.endsWith(".js"));
  const entry = initialJs.find(({ name }) => name === "renderer.js");
  const assets = stats.assets.flatMap((asset) => asset.children ?? [asset])
    .filter(({ name }) => /^renderer\/chunks\/.+\.js$/u.test(name ?? ""));
  assert(entry && assets.length > 0, "renderer entry and async chunk bytes are required");
  const bytes = (files) => files.reduce((total, { size }) => total + size, 0);
  return { entryBytes: entry.size, initialBytes: bytes(initialJs),
    asyncBytes: bytes(assets), asyncChunks: assets.length, totalBytes: bytes(initialJs) + bytes(assets) };
}

const [mainFile, branchFile] = process.argv.slice(2);
assert(mainFile && branchFile, "Usage: bun run compare:renderer-bundles <main-stats.json> <branch-stats.json>");
const main = measure(mainFile);
const branch = measure(branchFile);
const delta = Object.fromEntries(Object.keys(main).map((key) => [key, branch[key] - main[key]]));
console.log(JSON.stringify({ main, branch, delta }, null, 2));
