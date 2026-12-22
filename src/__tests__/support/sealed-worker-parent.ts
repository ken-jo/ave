import { writeFileSync } from "node:fs";
import { win32 } from "node:path";
import type { MxcPluginChildIntent } from "../../plugins/isolation/mxc-plugin-child.js";

export function createSealedWorkerParentIntent(
  pluginId: string, command: string, cwd: string, baseEnv: NodeJS.ProcessEnv,
): MxcPluginChildIntent {
  // The managed parent grants the directory of its first argument as the entry directory.
  const entry = win32.join(cwd, "entry.cjs");
  writeFileSync(entry, "process.stdin.resume();\n");
  return { pluginId, command, args: [entry], cwd, baseEnv, floorPierces: [], envelope: { read: [cwd], write: [] } };
}
