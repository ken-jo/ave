/** How this process was launched, captured once at the entry before the packaged scrub deletes test markers and forces
 * `NODE_ENV=production`. Later readers must use this, never the scrubbed environment. */
export interface LaunchIdentity {
  /** An end-to-end or test harness launched this process. */
  readonly harness: boolean;
  /** The resources folder was overridden. */
  readonly resourcesOverride: boolean;
}

let captured: LaunchIdentity | undefined;

/** The first capture wins: a later call, after the scrub, cannot rewrite it. */
export function captureLaunchIdentity(env: NodeJS.ProcessEnv = process.env): LaunchIdentity {
  captured ??= Object.freeze({
    harness: env.AVE_E2E !== undefined || env.NODE_ENV === "test",
    resourcesOverride: env.AVE_RESOURCES_DIR !== undefined,
  });
  return captured;
}

export function getLaunchIdentity(): LaunchIdentity | undefined {
  return captured;
}

export function __resetLaunchIdentityForTest(): void {
  captured = undefined;
}
