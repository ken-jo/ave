// The set-up that the files with many whole turns share. What made a turn slow there was the disk, not the decision.
// Nothing here loads product code: a mock factory imports this file while the product is being loaded.
import { existsSync } from "node:fs";
import { open } from "node:fs/promises";
import { delimiter, join } from "node:path";

type ProcessHomes = typeof import("../../../permissions/sandbox-process-home.js");

/** For `vi.mock` of `sandbox-process-home.js`. No command runs in these files, so the commands of one row share a private home. */
export function sharedProcessHome(real: ProcessHomes) {
  let shared: ReturnType<ProcessHomes["createSandboxProcessHome"]> | undefined;
  return { ...real, createSandboxProcessHome: () => {
    // Each row has its own data folder, and the home lies in it.
    if (!shared || !existsSync(shared.path)) shared = real.createSandboxProcessHome();
    return { ...shared, cleanup: async () => true };
  } };
}

/** For `beforeAll`; the answer undoes it. */
export async function spareTheDisk(): Promise<() => void> {
  // A checkpoint is written as ever; only its flush, which guards against a power loss, is left out.
  const file = await open(join(process.cwd(), "package.json"));
  const handles = Object.getPrototypeOf(file) as typeof file, flush = handles.sync;
  await file.close();
  // Not a spy: some parts restore all mocks after each row.
  handles.sync = async () => {};
  // Every command looks for its program in each folder of the search path, and a Windows runner has about seventy. Git's and the system's stay.
  const path = process.env.PATH;
  if (process.platform === "win32" && path !== undefined) {
    const system = (process.env.SystemRoot ?? "C:\\Windows").toLowerCase();
    const folders = path.split(delimiter).filter((folder) => folder.toLowerCase() === join(system, "system32") || existsSync(join(folder, "git.exe")));
    process.env.PATH = [...new Set(folders)].join(delimiter);
  }
  return () => {
    handles.sync = flush;
    if (path !== undefined) process.env.PATH = path;
  };
}
