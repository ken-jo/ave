import { relative, resolve } from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { normalizePath } from "vite";
import linuxTestTimes from "./linux-test-times.json" with { type: "json" };

// Keep CI scheduling separate from Vitest collection, setup and project definitions.
export function ciSequence() {
  if (process.env.AVE_WINDOWS_TEST_PLAN && process.env.AVE_WINDOWS_TEST_SHARD) return { sequencer: WindowsBatchSequencer };
  if (process.env.AVE_CI_WEIGHTED_SHARDS === "1") return { sequencer: CiVitestSequencer };
  return undefined;
}

const FALLBACK_MS = 1000;
const timings = linuxTestTimes.files as Record<string, number>;

// The Windows planner already divided the suites and put the longest first.
// The runner passes that order as ./file filters, including on coverage splits.
// Rank only the specs Vitest selected. Never select or discard specs here.
export class WindowsBatchSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]) {
    const rank = new Map<string, number>();
    for (const arg of process.argv) {
      if (arg.startsWith("./")) rank.set(normalizePath(resolve(this.ctx.config.root, arg)), rank.size);
    }
    const position = (file: TestSpecification) => rank.get(normalizePath(file.moduleId)) ?? rank.size;
    return [...files].sort((a, b) => a.project.config.sequence.groupOrder - b.project.config.sequence.groupOrder
      || position(a) - position(b));
  }
}

export class CiVitestSequencer extends BaseSequencer {
  private duration(file: TestSpecification) {
    const path = normalizePath(relative(this.ctx.config.root, file.moduleId));
    return Object.hasOwn(timings, path) ? timings[path] + FALLBACK_MS : FALLBACK_MS;
  }

  override async shard(files: TestSpecification[]) {
    const shardConfig = this.ctx.config.shard;
    if (!shardConfig) return files;
    const { index, count } = shardConfig;
    // Only shard one runs the full script suite (67 s at about three worker-seconds
    // per second), except on test-only PRs. Even if every file costs the minimum,
    // leave one file for shard one after the other shards catch up to its head start.
    const catchUpFiles = Math.ceil(linuxTestTimes.scriptTestWeightMs / FALLBACK_MS) * (count - 1);
    const scriptLoad = process.env.AVE_CI_FILTERED_SCRIPT_TESTS === "true" || files.length <= catchUpFiles
      ? 0 : linuxTestTimes.scriptTestWeightMs;
    const shards = Array.from({ length: count }, (_, i) => ({ files: [] as TestSpecification[], load: i === 0 ? scriptLoad : 0 }));
    const weighted = files.map(file => ({ file, weight: this.duration(file), key: `${file.project.name}:${file.moduleId}` }));
    weighted.sort((a, b) => b.weight - a.weight || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (const { file, weight } of weighted) {
      const shard = shards.reduce((lightest, candidate) => candidate.load < lightest.load ? candidate : lightest);
      shard.files.push(file);
      shard.load += weight;
    }
    return shards[index - 1].files;
  }

  override async sort(files: TestSpecification[]) {
    // Preserve the project's execution order and start its longest suites first.
    return [...files].sort((a, b) => a.project.config.sequence.groupOrder - b.project.config.sequence.groupOrder
      || (a.project.name < b.project.name ? -1 : a.project.name > b.project.name ? 1 : 0)
      || Number(b.project.config.isolate) - Number(a.project.config.isolate)
      || this.duration(b) - this.duration(a));
  }
}
