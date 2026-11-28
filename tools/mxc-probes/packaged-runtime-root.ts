import { establishMxcSandboxHomesParent } from "../../src/permissions/mxc-runtime-root.js";

export class ProbeRuntimeRootError extends Error {
  constructor(cause: unknown) {
    super(`Probe could not establish the container runtime root: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = "ProbeRuntimeRootError";
  }
}

/** Establishes the runtime root and HOME parent exactly as sandbox start-up does, before a probe may spawn. */
export function establishProbeRuntimeRoot(establish: () => string = establishMxcSandboxHomesParent): string {
  try { return establish(); }
  catch (error) { throw new ProbeRuntimeRootError(error); }
}
