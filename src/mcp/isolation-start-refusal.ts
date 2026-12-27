import {
  MxcCapabilityUnavailableError,
  MxcDescendantNestingError,
  MxcExtensionReadinessRefusedError,
  MxcHolderStartRefusedError,
  MxcWritableDenyAncestorError,
} from "../permissions/mxc-extension-errors.js";
import { PosixContainerPolicyError } from "../permissions/mxc-posix.js";
import { MxcRuntimeRootError } from "../permissions/mxc-runtime-floor.js";
import { errorMessage } from "../shared/error-message.js";
import { MCP_ISOLATION_REFUSED } from "../shared/mcp-error-code.js";

/**
 * Whether a server did not start because its isolation could not be set up. Only errors that say this by their type
 * count: the shared contract error, image, installation, bootstrap and cleanup errors have other causes too.
 */
function isIsolationStartRefusal(error: unknown): boolean {
  return error instanceof MxcCapabilityUnavailableError
    || error instanceof MxcDescendantNestingError
    || error instanceof MxcExtensionReadinessRefusedError
    || error instanceof MxcHolderStartRefusedError
    || error instanceof MxcWritableDenyAncestorError
    || error instanceof MxcRuntimeRootError
    || error instanceof PosixContainerPolicyError;
}

/** The text a server's row keeps for a failed start. The error itself keeps its type for the callers that read it. */
export function mcpStartFailureText(error: unknown): string {
  const message = errorMessage(error);
  return isIsolationStartRefusal(error) ? `${MCP_ISOLATION_REFUSED}: ${message}` : message;
}
