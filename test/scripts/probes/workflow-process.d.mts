import type { SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from "node:child_process";

export function spawnWorkflow(
  command: string,
  args: string[],
  options: SpawnSyncOptionsWithStringEncoding,
  expectedToolchainArgs?: string[],
): SpawnSyncReturns<string>;
