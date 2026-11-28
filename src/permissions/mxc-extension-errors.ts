import { t } from "../i18n/index.js";

export class MxcProcessContractError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MxcProcessContractError";
  }
}

export class MxcWritableDenyAncestorError extends MxcProcessContractError {
  readonly code = "writable-deny-ancestor";
  constructor() {
    super("Container denied path lies beneath a writable grant");
    this.name = "MxcWritableDenyAncestorError";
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
