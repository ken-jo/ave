import { win32 } from "node:path";
import {
  MxcCapabilityUnavailableError,
  MxcDescendantNestingError,
  MxcExtensionReadinessRefusedError,
  MxcHolderStartRefusedError,
  MxcSharedNameError,
  MxcWritableDenyAncestorError,
} from "../permissions/mxc-extension-errors.js";
import { PosixContainerPolicyError } from "../permissions/mxc-posix.js";
import { MxcRuntimeRootError } from "../permissions/mxc-runtime-floor.js";
import { errorMessage } from "../shared/error-message.js";
import { MCP_ISOLATION_REFUSED, mcpNameInTheWayMessage, type McpNameInTheWay } from "../shared/mcp-error-code.js";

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

/** The name in one of the package's own data folders that isolation refused the start for. In any other folder, such as one
 * the person allowed, moving the name away is no advice to give. */
export function findNameInTheWay(error: unknown, dataFolders: readonly (string | undefined)[]): McpNameInTheWay | undefined {
  if (!(error instanceof MxcSharedNameError || error instanceof MxcWritableDenyAncestorError)) return undefined;
  const folder = dataFolders.find(path => path !== undefined && win32.relative(path, error.grant) === "");
  const [name] = win32.relative(error.grant, error.denied).split("\\");
  return folder === undefined || !name || name === ".." ? undefined : { name, folder };
}

/** The text a server's row keeps for a failed start. The error itself keeps its type for the callers that read it. */
export function mcpStartFailureText(error: unknown, dataFolders: readonly (string | undefined)[] = []): string {
  const blocked = findNameInTheWay(error, dataFolders);
  if (blocked !== undefined) return mcpNameInTheWayMessage(blocked);
  const message = errorMessage(error);
  return isIsolationStartRefusal(error) ? `${MCP_ISOLATION_REFUSED}: ${message}` : message;
}
