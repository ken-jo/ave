import type { ShellExecutionFacts } from "../../shared/shell-execution.js";
import { withLocalityDecision } from "../../shared/local-path-io.js";
import { resolve as pathResolve } from "node:path";
import { resolveToolPathForPermission } from "../../shared/tool-path-resolution.js";
import type { Tool } from "../base.js";
import { selectDeclaredPathValues } from "../../shared/dotted-field-value.js";
import { extractShellCommands } from "../../shared/shell-command-fields.js";
import { stripCommandPath, tokenizeShell } from "../../shared/shell-tokenizer.js";
import { recursiveTraversalFlag } from "../../shared/shell-recursive-traversal.js";
import {
  findShellPathPolicyViolation,
  type ShellPathPolicyViolation,
} from "../shell-path-policy.js";

/** The input with each omitted path field bound to the value its tool executes with. */
export function withPathFieldDefaults(tool: Tool, input: Record<string, unknown>): Record<string, unknown> {
  const omitted = Object.entries(tool.pathFieldDefaults ?? {}).filter(([field]) => input[field] === undefined);
  return omitted.length === 0 ? input : { ...input, ...Object.fromEntries(omitted) };
}

// Extract declared file targets for sensitive-path hard blocks; native shells check command operands on their own surface.
export function extractTargetFilePaths(
  tool: Tool,
  input: unknown,
  cwd: string,
): string[] {
  if (!input || typeof input !== "object") return [];
  const obj = input as Record<string, unknown>;
  const fields = new Set<string>(tool.pathFields ?? []);
  const paths: string[] = [];
  for (const field of fields) {
    const values = selectDeclaredPathValues(obj, field);
    for (const value of values) {
      if (typeof value !== "string" || value.length === 0) continue;
      try {
        paths.push(resolveToolPathForPermission(value, cwd));
      } catch {
        // Tool schema validation owns argument-type failures.
      }
    }
  }
  return [...new Set(paths)];
}

/** Only changes the timing of an existing refusal. Match the flag in the verdict, never the localized message. */
export function isRecursiveCopyRefusal(command: string, violation: ShellPathPolicyViolation): boolean {
  if (violation.kind !== "recursive-traversal" || !violation.candidate) return false;
  for (const { argv } of tokenizeShell(command).leaves) {
    const verb = stripCommandPath(argv[0] ?? "");
    // A later copy can have the same flag as the command the path check actually refused.
    if (recursiveTraversalFlag(verb, argv) === violation.candidate) return verb === "cp";
  }
  return false;
}

// Check every command-bearing field, including cmd, script, and shellCommand; containment cannot inspect only command.
export function shellPathPolicyViolation(
  finalInput: Record<string, unknown>,
  sandboxRoot: string,
  allowedDirectories: readonly string[],
  blockReadsOutsideWorkingDirectories: boolean,
  facts?: ShellExecutionFacts & { readonly enclosingReadRoot?: string; readonly answeredRoots?: ReadonlySet<string> },
): ShellPathPolicyViolation | null {
  const commands = extractShellCommands(finalInput);
  if (commands.length === 0) {
    return { kind: "invalid-path", reason: "Shell path policy: missing command string" };
  }
  const cwdValue = finalInput.cwd;
  if (cwdValue !== undefined && typeof cwdValue !== "string") {
    return { kind: "invalid-path", reason: "Shell path policy: cwd must be a string when provided" };
  }
  const resolvedCwd = cwdValue
    ? pathResolve(sandboxRoot, cwdValue)
    : sandboxRoot;
  return withLocalityDecision(() => {
    for (const command of commands) {
      const violation = findShellPathPolicyViolation(
        command,
        resolvedCwd,
        sandboxRoot,
        allowedDirectories,
        blockReadsOutsideWorkingDirectories,
        facts,
      );
      if (violation) return violation;
    }
    return null;
  });
}
