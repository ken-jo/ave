import {
  MxcCapabilityUnavailableError,
  MxcDescendantNestingError,
  MxcExtensionReadinessRefusedError,
  MxcHolderStartRefusedError,
  MxcWritableDenyAncestorError,
} from "../permissions/mxc-extension-errors.js";
import { PosixContainerPolicyError } from "../permissions/mxc-posix.js";
import { MxcRuntimeRootError } from "../permissions/mxc-runtime-floor.js";

/**
 * Whether a server did not start because its isolation could not be set up. Only errors that say this by their type
 * count: the shared contract error, image, installation, bootstrap and cleanup errors have other causes too.
 */
export function isIsolationStartRefusal(error: unknown): error is Error {
  return error instanceof MxcCapabilityUnavailableError
    || error instanceof MxcDescendantNestingError
    || error instanceof MxcExtensionReadinessRefusedError
    || error instanceof MxcHolderStartRefusedError
    || error instanceof MxcWritableDenyAncestorError
    || error instanceof MxcRuntimeRootError
    || error instanceof PosixContainerPolicyError;
}
