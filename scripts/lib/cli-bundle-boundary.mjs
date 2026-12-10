import { dirname, posix } from "node:path";

export const CLI_ENTRY_POINT = "src/cli/ave-cli-main.ts";

const DESKTOP_MODULES = ["src/main.ts", "src/app-entry.ts", "src/desktop-boot.ts"];
const DESKTOP_DIRECTORIES = ["src/ipc/", "src/ui/"];

function isDesktopPackage(path) {
  return path === "electron" || path.startsWith("electron/") || path === "electron-updater" || path.startsWith("@sentry/electron");
}

function sourcePath(path) {
  const normalized = path.replaceAll("\\", "/");
  const index = normalized.lastIndexOf("src/");
  return index < 0 ? normalized : normalized.slice(index);
}

function assertCliDependency(owner, dependency) {
  const source = sourcePath(dependency.path);
  if (isDesktopPackage(dependency.path)
    || DESKTOP_MODULES.includes(source)
    || DESKTOP_DIRECTORIES.some((directory) => source.startsWith(directory))) {
    throw new Error(`cli-desktop-dependency: ${owner} -> ${dependency.path}`);
  }
}

/** The packaged `ave` command runs as Node without the desktop: reject Electron, the desktop entry and IPC/UI modules in its graph. */
export function assertCliBundleBoundary(metafile, entryPoint = CLI_ENTRY_POINT) {
  const entry = Object.keys(metafile.inputs).find((name) => name === entryPoint || name.endsWith(`/${entryPoint}`));
  if (!entry) throw new Error(`cli-entry-missing: ${entryPoint}`);
  const visited = new Set();
  const pending = [entry];
  while (pending.length > 0) {
    const current = pending.pop();
    if (visited.has(current)) continue;
    visited.add(current);
    const input = metafile.inputs[current];
    if (!input) throw new Error(`cli-input-missing: ${current}`);
    for (const dependency of input.imports) {
      assertCliDependency(current, dependency);
      if (!dependency.external) pending.push(dependency.path);
    }
  }
  const outputs = new Map(Object.entries(metafile.outputs ?? {}));
  const outputEntry = [...outputs].find(([, value]) => value.entryPoint === entry);
  if (!outputEntry) return { inputCount: visited.size };
  const outputVisited = new Set();
  const outputPending = [outputEntry[0]];
  while (outputPending.length > 0) {
    const current = outputPending.pop();
    if (outputVisited.has(current)) continue;
    outputVisited.add(current);
    const output = outputs.get(current);
    if (!output) throw new Error(`cli-output-missing: ${current}`);
    for (const dependency of output.imports) {
      if (isDesktopPackage(dependency.path)) throw new Error(`cli-desktop-dependency: ${current} -> ${dependency.path}`);
      if (!dependency.external) outputPending.push(outputs.has(dependency.path) ? dependency.path : posix.join(dirname(current), dependency.path));
    }
  }
  return { inputCount: visited.size };
}
