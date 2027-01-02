import type { ObligationSource } from "./admitted-obligation.js";
import { t } from "../i18n/index.js";
import { boundedPathDisplay } from "./bounded-path-display.js";

export class MxcProcessContractError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MxcProcessContractError";
  }
}

/** A descendant's declared grants nest with its live parent's: the same declaration is refused every time. */
export class MxcDescendantNestingError extends MxcProcessContractError {}

export class MxcBootstrapRefusedError extends MxcProcessContractError {
  readonly code = "bootstrap-refused";
  constructor(readonly win32Status: number) {
    super(`Extension bootstrap refused startup (Win32 ${win32Status})`);
    this.name = "MxcBootstrapRefusedError";
  }
}

export function isMxcBootstrapWin32Status(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 0xffffffff;
}

// Each path shown within this many UTF-8 bytes, so a 500-byte cut of the longest template keeps the code.
const DENY_ANCESTOR_DISPLAY_BYTES = 120;

/** A denied path lies beneath a writable grant: a writer there could move the denied object away from its name. */
export class MxcWritableDenyAncestorError extends MxcProcessContractError {
  readonly code = "writable-deny-ancestor";
  constructor(readonly denied: string, readonly grant: string) {
    super(t("be_mxcExtensionErrors.writableDenyAncestor", {
      denied: boundedPathDisplay(denied, DENY_ANCESTOR_DISPLAY_BYTES),
      grant: boundedPathDisplay(grant, DENY_ANCESTOR_DISPLAY_BYTES),
      code: "writable-deny-ancestor",
    }));
    this.name = "MxcWritableDenyAncestorError";
  }
}

/** An existing protected name directly in a folder two holders share, which they do not hold the same way. */
export class MxcSharedNameError extends MxcProcessContractError {
  constructor(refusal: string, readonly denied: string, readonly grant: string) {
    super(`${refusal}: ${boundedPathDisplay(denied, DENY_ANCESTOR_DISPLAY_BYTES)}`);
    this.name = "MxcSharedNameError";
  }
}

export type ProtectedNameScope = readonly {
  readonly denied: string;
  readonly grant: string;
  readonly kind: "staging" | "required-protected-name";
  readonly denyRows: readonly Readonly<{ row: string; source: ObligationSource }>[];
  readonly identities: readonly Readonly<{ path: string; fingerprint: string }>[];
}[];

/** Issued only by the holder preflight before native admission begins. */
export class MxcProtectedNameLimitationError extends MxcWritableDenyAncestorError {
  constructor(conflict: MxcWritableDenyAncestorError, readonly scope: ProtectedNameScope) {
    super(conflict.denied, conflict.grant);
    this.name = "MxcProtectedNameLimitationError";
  }
}

export class WindowsExtensionDefinitionChangedError extends MxcProcessContractError {
  constructor(options?: ErrorOptions) {
    super("Windows extension launch definition changed before creation", options);
    this.name = "WindowsExtensionDefinitionChangedError";
  }
}

export class MxcProcessCleanupError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MxcProcessCleanupError";
  }
}

export class MxcImagePathUnverifiedError extends MxcProcessContractError {
  readonly code = "image-path-unverified";
  constructor(options?: ErrorOptions) {
    super("Extension image path could not be held for native creation", options);
    this.name = "MxcImagePathUnverifiedError";
  }
}

export class DependencySealMismatchError extends MxcProcessContractError {
  readonly code = "dependency-seal-mismatch";
  constructor() {
    super("The installed worker dependency does not match its seal.");
    this.name = "DependencySealMismatchError";
  }
}

export class DependencyLaunchUnsupportedError extends MxcProcessContractError {
  readonly code = "dependency-launch-unsupported";
  constructor() {
    super("Sealed dependency workers are unsupported on this platform");
    this.name = "DependencyLaunchUnsupportedError";
  }
}

export class ManagedPythonUnverifiedError extends MxcProcessContractError {
  readonly code = "managed-python-unverified";
  constructor(readonly reason?: string) {
    super(reason ? `Managed Python verification failed (${reason})` : "Managed Python verification failed");
    this.name = "ManagedPythonUnverifiedError";
  }
}

export class MxcExternalImageLimitationError extends MxcImagePathUnverifiedError {
  readonly scope: ProtectedNameScope = [];

  constructor(readonly image: string) {
    super();
    this.name = "MxcExternalImageLimitationError";
  }
}

export type MxcHostLimitation = MxcProtectedNameLimitationError | MxcExternalImageLimitationError;

export function isMxcHostLimitation(error: unknown): error is MxcHostLimitation {
  return error instanceof MxcProtectedNameLimitationError || error instanceof MxcExternalImageLimitationError;
}

export class MxcInstallAclWeakError extends MxcProcessContractError {
  readonly code = "install-acl-weak";
  constructor(options?: ErrorOptions) {
    super("Extension image requires an administrator-owned and write-protected installation", options);
    this.name = "MxcInstallAclWeakError";
  }
}

/** The native creation call's own failure, as the SDK reported it. */
export interface MxcLaunchRejection {
  readonly code: string;
  readonly operation: string;
  readonly nativeCode: string;
  readonly ffiStatus: number;
}

/**
 * The SDK refused native creation with a native status before any process handle existed. Still a cleanup error, so
 * every caller keeps the same fail-closed handling; only a diagnostic reads `launch`.
 */
export class MxcLaunchRejectedError extends MxcProcessCleanupError {
  constructor(message: string, readonly launch: MxcLaunchRejection, options?: ErrorOptions) {
    super(message, options);
    this.name = "MxcLaunchRejectedError";
  }
}

export function mxcLaunchRejection(error: unknown): MxcLaunchRejection | undefined {
  return error instanceof MxcLaunchRejectedError ? error.launch : undefined;
}

/** A macOS holder start that the container refused before the holder ran: nothing of it is left, the sweep proved it. */
export class MxcHolderStartRefusedError extends MxcProcessContractError {
  constructor(readonly reason: "request-rejected" | "holder-start-failed" | "integrity", detail: string, options?: ErrorOptions) {
    super(`Container start refused (${reason}): ${detail}`, options);
    this.name = "MxcHolderStartRefusedError";
  }
}

export class MxcSupervisorLostError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MxcSupervisorLostError";
  }
}

export class MxcCapabilityUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MxcCapabilityUnavailableError";
  }
}

export class MxcBaseContainmentUnavailableError extends MxcCapabilityUnavailableError {
  constructor(options?: ErrorOptions) {
    super("Required base containment is unavailable", options);
    this.name = "MxcBaseContainmentUnavailableError";
  }
}

/** The SDK's koffi instance does not run asynchronous native calls on the stack the shell supervisor configured. */
export class MxcNativeCallStackError extends MxcCapabilityUnavailableError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MxcNativeCallStackError";
  }
}

export class WorkerTransportUnsupportedError extends Error {
  readonly code = "worker-transport-unsupported";
  constructor() {
    super(t("be_mxcExtensionErrors.workerTransportUnsupported", { code: "worker-transport-unsupported" }));
    this.name = "WorkerTransportUnsupportedError";
  }
}

/** Extension backend readiness is checking or rejected: the start is refused, never run unconfined. A contract error, so
 * callers that treat readiness refusals as `MxcProcessContractError` keep doing so. */
export class MxcExtensionReadinessRefusedError extends MxcProcessContractError {
  readonly code = "extension-readiness-refused";
  constructor() {
    super(t("be_mxcExtensionErrors.readinessRefused", { code: "extension-readiness-refused" }));
    this.name = "MxcExtensionReadinessRefusedError";
  }
}

/** A selected container backend refuses a holder adapter that still creates processes through the legacy wrap. */
export class MxcNativeEntryRequiredError extends Error {
  readonly code = "native-entry-required";
  constructor() {
    super(t("be_mxcExtensionErrors.nativeEntryRequired", { code: "native-entry-required" }));
    this.name = "MxcNativeEntryRequiredError";
  }
}
