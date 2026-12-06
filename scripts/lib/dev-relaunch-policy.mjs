import policy from "../../src/shared/app-relaunch-policy.json" with { type: "json" };

export function shouldRelaunchDevChild(code, signal) {
  return code === policy.devExitCode && signal === null;
}

/** The launcher's own exit code once the app has ended: a failed boot or crash fails the launcher, a clean quit does not. */
export function devRunnerExitCode(code, signal) {
  if (code === 0) return 0;
  if (typeof code === "number") return code;
  return signal === null ? 0 : 1;
}
