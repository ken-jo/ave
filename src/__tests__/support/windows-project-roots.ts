import { onTestFinished } from "vitest";
import { windowControlsPlacement } from "../../shared/shell-geometry.js";

/** Run the rest of this test as if the computer that holds the project roots ran Windows. Nothing else changes system. */
export function placeProjectRootsOnWindows(): void {
  const scope = globalThis as { avePlatform?: unknown };
  const own = scope.avePlatform;
  scope.avePlatform = { platform: "win32", isDarwin: false, windowControls: windowControlsPlacement("win32") };
  onTestFinished(() => {
    if (own === undefined) delete scope.avePlatform;
    else scope.avePlatform = own;
  });
}
