// Dependency failures may contain local paths: keep raw wording in host logs and map user surfaces to codes. Unknown wording still fails as dependency-check-failed; drift tests pin package messages.
import type { SandboxStartFailureCause } from "../shared/sandbox-capability-info.js";

const LINUX_DEPENDENCY_PATTERNS: ReadonlyArray<readonly [RegExp, SandboxStartFailureCause]> = [
  [/\bbubblewrap \(bwrap\) not (?:installed|executable)\b/, "missing-bwrap"],
  [/^socat not (?:installed|executable)\b/, "missing-socat"],
  [/^ripgrep \(.*\) not found\b/, "missing-ripgrep"],
];

// Report each cause once, in dependency-check order.
export function classifySandboxDependencyErrors(
  platform: NodeJS.Platform,
  errors: readonly string[],
): SandboxStartFailureCause[] {
  if (errors.length === 0) {
    throw new Error("classifySandboxDependencyErrors: called without a dependency error");
  }
  const causes: SandboxStartFailureCause[] = [];
  for (const error of errors) {
    const cause = platform === "linux" ? linuxCause(error) : "dependency-check-failed";
    if (!causes.includes(cause)) causes.push(cause);
  }
  return causes;
}

function linuxCause(error: string): SandboxStartFailureCause {
  const match = LINUX_DEPENDENCY_PATTERNS.find(([pattern]) => pattern.test(error));
  return match ? match[1] : "dependency-check-failed";
}
