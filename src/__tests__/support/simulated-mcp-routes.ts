import { vi } from "vitest";
import * as pathFacts from "../../shared/windows-path-facts.js";
import * as localPaths from "../../shared/local-path-io.js";

export function simulateWindowsRoutes() {
  if (process.platform === "win32") return;
  const pin = pathFacts.pinWindowsPaths;
  // Simulations keep POSIX host paths and obtain native identities from the existing fixture.
  const simulatedPin = vi.spyOn(pathFacts, "pinWindowsBootPaths")
    .mockImplementation(async (paths, options) => pin(paths, options));
  const simulatedWalk = vi.spyOn(localPaths, "inspectUnlinkedLocalPaths")
    .mockImplementation(async (paths, read) => paths.map((path, index) => {
      localPaths.withLocalityDecision(() => localPaths.admitLocalRoute(path, { maxSymlinkHops: 0 }));
      return read(path, index);
    }));
  const simulatedRoute = vi.spyOn(localPaths, "withInspectedLocalRoute").mockImplementation(async (path, read) =>
    localPaths.withLocalityDecision(() => {
      localPaths.admitLocalRoute(path);
      return read();
    }));
  return () => {
    simulatedRoute.mockRestore();
    simulatedWalk.mockRestore();
    simulatedPin.mockRestore();
  };
}
