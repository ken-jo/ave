// Write the static boot splash into src/index.html's generated region, or with --check fail when the committed region
// differs from the generator (src/main/bootstrap-splash-markup.ts). Print exactly one outcome line.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderIndexBootSplash, withIndexBootSplash } from "../src/main/bootstrap-splash-markup.js";

const LABEL = "[boot-splash]";
const INDEX = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "index.html");

async function run(args: readonly string[]): Promise<string> {
  if (args.length > 1 || (args.length === 1 && args[0] !== "--check")) {
    throw new Error(`unexpected arguments '${args.join(" ")}'; the only option is --check`);
  }
  const committed = readFileSync(INDEX, "utf8");
  const generated = withIndexBootSplash(committed, await renderIndexBootSplash());
  if (args[0] === "--check") {
    if (generated !== committed) throw new Error("src/index.html's boot splash differs from its generator. Run `bun run generate:boot-splash` and commit the result.");
    return "src/index.html's boot splash matches its generator";
  }
  if (generated === committed) return "src/index.html's boot splash is current";
  writeFileSync(INDEX, generated, "utf8");
  return "wrote the boot splash into src/index.html";
}

try {
  console.log(`${LABEL} ${await run(process.argv.slice(2))}`);
} catch (error) {
  console.error(`${LABEL} ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
