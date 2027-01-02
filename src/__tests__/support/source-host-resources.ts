import { resolve } from "node:path";
import { vi } from "vitest";
import * as hostResources from "../../main/host-resources.js";

/** Register the source-tree resources. The suite setup does this for every file; a file repeats it only after a module reset or a replacement. */
export function registerSourceHostResources(): void {
  hostResources.configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
}

/** Read the resources from a registry nothing configured, until the returned function restores the suite's own. */
export async function unregisterHostResources(): Promise<() => void> {
  const unconfigured = "../../main/host-resources.js?unconfigured";
  const blank = await import(/* @vite-ignore */ unconfigured) as typeof hostResources;
  const spies = [
    vi.spyOn(hostResources, "getHostResources").mockImplementation(blank.getHostResources),
    vi.spyOn(hostResources, "getConfiguredHostResources").mockImplementation(blank.getConfiguredHostResources),
  ];
  return () => { for (const spy of spies) spy.mockRestore(); };
}
