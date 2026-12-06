/** Sandbox-required jobs must fail when confinement cannot initialize; optional local runs report a skip. */
import type { TestContext } from "vitest";
import { detectNativePosixShellSupport } from "../../../__tests__/support/native-sandbox.js";
import { detectHostMxcPrerequisites } from "../../../permissions/mxc-windows.js";
import { errorMessage } from "../../../shared/error-message.js";

/** Required measurement flag for confinement jobs. */
export function sandboxCasesRequired(): boolean {
  return process.env.AVE_REQUIRE_SANDBOX_CASES === "1";
}

export async function sandboxCasesRun(): Promise<boolean> {
  if (process.platform === "darwin" || process.platform === "linux") {
    const { platform, support } = await detectNativePosixShellSupport();
    if (support.state === "available") return true;
    if (sandboxCasesRequired()) {
      throw new Error(`AVE_REQUIRE_SANDBOX_CASES=1 but the ${platform} native shell detector refused the route: ${JSON.stringify(support)}`);
    }
    return false;
  }
  if (process.platform === "win32") {
    const support = await detectHostMxcPrerequisites().catch((error: unknown) => ({
      state: "unavailable" as const, reason: "probe-failed", detail: errorMessage(error),
    }));
    if (support.state === "available") return true;
    if (sandboxCasesRequired()) {
      throw new Error(`AVE_REQUIRE_SANDBOX_CASES=1 but the Windows native container detector refused the route: ${support.reason}: ${support.detail}`);
    }
    return false;
  }
  if (sandboxCasesRequired()) {
    throw new Error(
      "AVE_REQUIRE_SANDBOX_CASES=1 but the native confinement route is unavailable on this "
        + "machine, so the confinement cases would pass without measuring anything. "
        + "Install the platform backend (macOS needs none; Linux needs bubblewrap) or "
        + "unset the variable and accept that these cases do not run here.",
    );
  }
  return false;
}

/** Report unavailable confinement as a skip locally and a failure in required jobs. */
export async function requireSandboxCases(test: TestContext): Promise<void> {
  if (!(await sandboxCasesRun())) test.skip("The native confinement route is unavailable");
}
