import type { Tool } from "../base.js";
import { isCanonicalFileTool } from "../file-tools.js";
import { isCanonicalWebFetchTool } from "../web-fetch.js";
import { isCanonicalBrowserFetchTool, isCanonicalBrowserNavigationTool } from "../browser-tools.js";
import { parsePatchEnvelope } from "../../shared/patch-envelope.js";
import { selectDeclaredPathValues } from "../../shared/dotted-field-value.js";
import { resolveToolPathForPermission } from "../../shared/tool-path-resolution.js";
import { caseFoldForMatch } from "../../permissions/sensitive-paths.js";
import type { PathEffect } from "../../permissions/allowed-directories.js";
import type { ScopedRuleSubject } from "../../permissions/rules/scoped-rule-matcher.js";

/** Source operands are reads; a destination sharing that identity still mutates it. */
export function canonicalFilePathEffect(tool: Tool, input: Record<string, unknown>, path: string, cwd: string): PathEffect {
  if (!isCanonicalFileTool(tool)) return tool.category === "read" ? "read" : "write";
  const source = tool.name === "copy_path" ? input.sourcePath : tool.name === "extract_archive" ? input.archivePath : undefined;
  if (typeof source !== "string") return tool.category === "read" ? "read" : "write";
  const identity = (value: string) => caseFoldForMatch(resolveToolPathForPermission(value, cwd));
  const target = identity(path);
  if (typeof input.destinationPath === "string" && identity(input.destinationPath) === target) return "write";
  return identity(source) === target ? "read" : "write";
}

/** The paths a file tool moves, each with its new name, as the call spells them. */
export function canonicalFileMoves(tool: Tool, input: Record<string, unknown>): ReadonlyMap<string, string> {
  if (!isCanonicalFileTool(tool)) return new Map();
  if (tool.name === "move_file" && typeof input.sourcePath === "string" && typeof input.destinationPath === "string") return new Map([[input.sourcePath, input.destinationPath]]);
  const patch = tool.name === "apply_patch" && typeof input.patch === "string" ? parsePatchEnvelope(input.patch) : undefined;
  return new Map(patch?.ok ? patch.operations.flatMap((operation) => operation.kind === "update" && operation.moveTo !== null ? [[operation.path, operation.moveTo] as const] : []) : []);
}

/** Only host-created identities may supply a privileged rule subject. */
export function scopedRuleSubjectFor(tool: Tool, input: Record<string, unknown>, cwd: string, targets?: readonly { filePath: string; canonicalPath: string }[]): ScopedRuleSubject | undefined {
  if (isCanonicalFileTool(tool) && tool.category === "write" && tool.pathFields.length > 0) {
    const paths = (tool.pathFields ?? []).flatMap((field) => selectDeclaredPathValues(input, field))
      .filter((value): value is string => typeof value === "string" && value.length > 0);
    return { kind: "edit", paths, pathEffects: paths.map(path => canonicalFilePathEffect(tool, input, path, cwd)), cwd, ...(targets === undefined ? {} : { targets }) };
  }
  if ((isCanonicalWebFetchTool(tool) || isCanonicalBrowserFetchTool(tool)) && typeof input.url === "string") {
    return { kind: "webfetch", url: input.url, privateNetwork: isCanonicalWebFetchTool(tool) && input.allowPrivateNetwork === true };
  }
  if (isCanonicalBrowserNavigationTool(tool) && typeof input.url === "string") {
    return { kind: "webfetch", url: input.url, requiresSiteApproval: true };
  }
  if (tool.source === "mcp" && tool.mcpServerId) {
    return { kind: "mcp", server: tool.mcpServerId, tool: tool.mcpRuleIdentity?.tool ?? tool.name, nonDestructive: tool.mcpRuleIdentity?.nonDestructive === true };
  }
  return undefined;
}
