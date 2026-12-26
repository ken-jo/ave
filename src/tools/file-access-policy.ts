import { pathEffectIsConfined, type PathEffect } from "../permissions/allowed-directories.js";
import {
  createAveRuntimeAreaMatcher,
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
import { matcherMemo, withLocalityDecision, withSharedLookups } from "../shared/local-path-io.js";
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

/**
 * Every Ave process's container runtime root is Ave's own state, admitted to no host file tool for any effect: the
 * runtime floor (on macOS and Linux the shared parent of the per-process roots, on Windows the one root). The tools run
 * in the main process, and on Linux an open and close of an instance lock file there drops this process's POSIX lock,
 * after which another instance's start-up sweep may remove a live root.
 */
function withRuntimeFloor(match: (path: string) => string | null): (path: string) => string | null {
  const runtimeArea = createAveRuntimeAreaMatcher();
  return (path) => match(path) ?? runtimeArea(path);
}

export function admissionDeniedFilePattern(path: string, effect: PathEffect = "read"): string | null {
  return asSpelledThenResolved(withRuntimeFloor((candidate) => isAdmissionDeniedPath(candidate, effect)))(path);
}

/**
 * Reusable file path predicates. Resolved policy anchors, and every lookup behind a judgment, are shared within the
 * current locality decision.
 */
export function createFilePathPolicy(effect: PathEffect = "read", options: { keyMaterialByName?: boolean } = {}): {
  sensitive: (path: string) => string | null;
  admissionDenied: (path: string) => string | null;
} {
  const canonicalize = createPathCanonicalizer();
  const sensitive = asSpelledThenResolved(createSensitivePathMatcher(effect, undefined, canonicalize, options));
  const admissionDenied = asSpelledThenResolved(withRuntimeFloor(createAdmissionDeniedPathMatcher(effect, undefined, canonicalize)));
  return {
    sensitive: (path) => withSharedLookups(() => sensitive(path)),
    admissionDenied: (path) => withSharedLookups(() => admissionDenied(path)),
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
  return (path) => withSharedLookups(() => skip(path));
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
