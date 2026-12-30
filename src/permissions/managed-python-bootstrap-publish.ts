import { lstatSync } from "node:fs";
import { win32 } from "node:path";
import { createAveHomeAuthorityFileIf } from "../shared/ave-home-authority.js";
import { assertAveHomeRuntimeBoundary } from "../shared/ave-home.js";
import {
  assertManagedPythonBootstrap,
  assertOrdinaryManagedPythonPath,
  managedPythonBootstrapPath,
  SELF_PIPE_SOURCE,
} from "./managed-python-worker.js";
import { ManagedPythonUnverifiedError } from "./mxc-extension-errors.js";

/** Publish once inside the managed environment's existing Python read root. */
export async function prepareManagedPythonBootstrap(image: string): Promise<string> {
  const path = managedPythonBootstrapPath(image);
  const assertParent = () => {
    assertAveHomeRuntimeBoundary();
    assertOrdinaryManagedPythonPath(win32.dirname(path), true);
  };
  try {
    assertParent();
    if (!lstatSync(path, { throwIfNoEntry: false })) {
      await createAveHomeAuthorityFileIf(path, SELF_PIPE_SOURCE, () => {
        assertParent();
        return true;
      });
    }
  } catch {
    throw new ManagedPythonUnverifiedError("self-pipe bootstrap publication or parent verification failed");
  }
  assertManagedPythonBootstrap(image);
  return path;
}
