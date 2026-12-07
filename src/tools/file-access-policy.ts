import { pathEffectIsConfined, type PathEffect } from "../permissions/allowed-directories.js";
import {
  canonicalizePathForMatch,
  createAdmissionDeniedPathMatcher,
  createPathCanonicalizer,
  createSensitivePathMatcher,
  isAdmissionDeniedPath,
  isSensitivePath,
  isConfiguredSessionReadPath,
  resolvePathForPolicy,
} from "../permissions/sensitive-paths.js";
import { createStageWorkspacesMatcher } from "../permissions/stage-workspace-binding.js";
import { matcherMemo, withLocalityDecision } from "../shared/local-path-io.js";
import { markHostRefusal } from "./host-refusal.js";
import { validateSandboxPath } from "../sandbox/path-validator.js";
import type { ToolExecutionContext, ToolExecutionResult } from "./types.js";

/** A path is judged as spelled and then as it resolves now. */
function asSpelledThenResolved(match: (path: string) => string | null): (path: string) => string | null {
  return (path) => withLocalityDecision(() => match(path) ?? match(resolvePathForPolicy(path)));
}

export function sensitiveFilePattern(path: string, effect: PathEffect = "read"): string | null {
  return asSpelledThenResolved((candidate) => isSensitivePath(candidate, effect))(path);
}

export function admissionDeniedFilePattern(path: string, effect: PathEffect = "read"): string | null {
  return asSpelledThenResolved((candidate) => isAdmissionDeniedPath(candidate, effect))(path);
}

/**
 * Reusable file path predicates. Resolved policy anchors, and the lookups behind them, are shared within the current
 * locality decision.
 */
export function createFilePathPolicy(effect: PathEffect = "read", options: { keyMaterialByName?: boolean } = {}): {
  sensitive: (path: string) => string | null;
  admissionDenied: (path: string) => string | null;
} {
  const canonicalize = createPathCanonicalizer();
  return {
    sensitive: asSpelledThenResolved(createSensitivePathMatcher(effect, undefined, canonicalize, options)),
    admissionDenied: asSpelledThenResolved(createAdmissionDeniedPathMatcher(effect, undefined, canonicalize)),
  };
}

/**
 * For a walk down from `root`: whether an entry lies in the stage workspaces folder and is passed over, as a secret file is. A root
 * inside that folder was decided at the permission floor, so nothing beneath it is passed over.
 */
export function createStageWorkspacesSkip(root: string): (path: string) => boolean {
  const inside = createStageWorkspacesMatcher();
  const owner = {};
  const skip = (path: string) => withLocalityDecision(() => {
    const memo = matcherMemo<boolean>(owner);
    let rootInside = memo.get("inside");
    if (rootInside === undefined) {
      rootInside = inside(root) || inside(resolvePathForPolicy(root));
      memo.set("inside", rootInside);
    }
    return !rootInside && inside(path);
  });
  if (process.platform !== "win32") skip(root);
  return skip;
}

/** Execute-time sensitive and directory gates shared by native file operations. */
export function ensureFileAccess(
  path: string,
  context: ToolExecutionContext,
  effect: PathEffect,
): ToolExecutionResult | null {
  return withLocalityDecision(() => {
    const sensitive = admissionDeniedFilePattern(path, effect);
    if (sensitive) {
      return markHostRefusal({ output: `Sensitive path: ${path} matches ${sensitive}`, isError: true });
    }
    if (effect === "read" && isConfiguredSessionReadPath(canonicalizePathForMatch(path))) return null;
    if (!pathEffectIsConfined(effect, context.blockReadsOutsideWorkingDirectories === true)) {
      return null;
    }
    const check = validateSandboxPath(path, context.cwd, [...context.extraAllowedDirectories]);
    if (!check.allowed) {
      return markHostRefusal({ output: `Sandbox: ${check.reason}`, isError: true });
    }
    return null;
  });
}
