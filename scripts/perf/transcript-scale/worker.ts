import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { generate } from "./fixture.js";
import { measureReader } from "./reader.js";
import { type Sample, summarize } from "./results.js";

export type Job = "open" | "scan" | "renderer" | "fourTiles";

async function run(job: Job, home: string, dir: string) {
  switch (job) {
    case "scan": {
      const { bounded, samples } = await measureReader(home, false);
      const result = summarize(samples.map(({ failure, ms, count, wholeReads, peakMiB }): Sample =>
        failure ? { error: failure } : { scanMs: ms, rows: count, wholeReads, peakRssMiB: peakMiB },
      ));
      return { ...result, reader: bounded ? "scanSessionRows" : "loadSession" };
    }
    case "open": {
      const { measureOpen } = await import("./open.js");
      return measureOpen(home);
    }
    case "renderer":
    case "fourTiles": {
      const { measureBrowser } = await import("./browser.js");
      return measureBrowser(home, dir, job === "renderer" ? 1 : 4);
    }
  }
}

const [job, dir, size] = process.argv.slice(2);
const home = process.env.AVE_HOME;
if (!home || !dir) throw new Error("Missing benchmark directories");
if (job === "fixture") {
  generate(home, Number(size));
} else {
  const stage = await run(job as Job, home, dir);
  writeFileSync(join(home, `${job}.json`), JSON.stringify(stage));
}
