import { WINDOWS_COMMAND_LINE_LIMIT, windowsCommandLineLength } from "../windows-command-line.js";

export interface WindowsPathBatch {
  operands: readonly string[];
  positions?: readonly number[];
}

export function windowsPathBatches(helper: string, mode: "--pin" | "--dacl", flags: readonly string[], paths: readonly string[]): WindowsPathBatch[] {
  const fixed = windowsCommandLineLength(helper, [mode, ...flags]);
  const batches: WindowsPathBatch[] = [];
  let operands: string[] = [];
  let positions: number[] = [];
  const pins = new Map<string, number>();
  let units = fixed;
  for (const path of paths) {
    // Share only exact spellings in this read. Each grant still checks its own history.
    const previous = pins.get(path);
    if (previous !== undefined) {
      positions.push(previous);
      continue;
    }
    const cost = windowsCommandLineLength(path, []);
    if (operands.length && units + cost > WINDOWS_COMMAND_LINE_LIMIT) {
      batches.push({ operands, positions });
      operands = [];
      positions = [];
      pins.clear();
      units = fixed;
    }
    if (mode === "--pin") pins.set(path, operands.length);
    positions.push(operands.length);
    operands.push(path);
    units += cost;
  }
  if (operands.length) batches.push({ operands, positions });
  return batches;
}
