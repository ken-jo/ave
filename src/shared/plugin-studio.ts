import type { AgentPluginMcpDiagnostic } from "./agent-plugin-mcp-diagnostic.js";
import type { AgentPluginComponents } from "../marketplace/catalog/types.js";
import type { McpServerConfigDto } from "../mcp/types.js";
import type { ImportedHookEntry } from "../hooks/hook-import-export.js";
import type { ComponentConsent } from "./git-marketplace.js";

export type StudioOrigin =
  | { kind: "copied"; from: { kind: string; name: string; version?: string } }
  | { kind: "user-store"; path: string }
  | { kind: "conversation"; sessionId: string }
  | { kind: "typed" };

export interface StudioPart { path: string; origin: StudioOrigin }
export interface StudioDiagnostic {
  group: "lost" | "rewritten" | "needs-input";
  path: string;
  message: string;
  mcpDiagnostic?: AgentPluginMcpDiagnostic;
}
export interface StudioLintFinding { path: string; matched: string; message: string }
export interface StudioDraft {
  version: 1;
  name: string;
  createdAt: string;
  updatedAt: string;
  parts: StudioPart[];
  reviewed?: { treeDigest: string; at: string };
  writeState?: "pending";
  sharedAt?: string;
  diagnostics: StudioDiagnostic[];
  pendingHooks: ImportedHookEntry[];
  connectorCopies?: StudioConnectorCopy[];
}
interface StudioConnectorCopy {
  serverId: string;
  specDigest?: string;
  confirmedArgs: Record<string, string>;
  confirmedEnv: Record<string, string>;
  argsCount: number;
  envCount: number;
}
export interface StudioConnectorStatus {
  serverId: string;
  argsCount: number;
  envCount: number;
  confirmedArgs: number;
  confirmedEnv: number;
  status: "needs-confirmation" | "confirmed" | "stale";
}
export interface StudioConnectorCopyPreview {
  serverId: string;
  spec: McpServerConfigDto;
  specDigest: string;
  args: Array<{ index: number; value: string; digest: string; warning?: string }>;
  env: Array<{ name: string; value: string; digest: string; warning?: string }>;
}
export interface StudioConnectorConfirmation {
  specDigest: string;
  args: Array<{ index: number; digest: string }>;
  env: Array<{ name: string; digest: string }>;
}
export interface StudioDraftView {
  draft: StudioDraft;
  files: Array<{ path: string; text: string | null }>;
  treeDigest: string;
  reviewStatus: "reviewed" | "needs-review";
  diagnostics: StudioDiagnostic[];
  lint: StudioLintFinding[];
  components: AgentPluginComponents | null;
  errors: string[];
  connectorStatuses: StudioConnectorStatus[];
}
export interface StudioWriteRequest {
  name: string;
  version?: string;
  description?: string;
  files?: Array<{ path: string; text: string }>;
  removePaths?: string[];
  references?: Array<{ kind: "skill" | "routine" | "prompt" | "agent" | "connector"; name: string }>;
  adaptedHooks?: Array<{ index: number; command: string[] }>;
}
export interface StudioAvailableParts {
  skills: Array<{ name: string; description: string }>;
  routines: Array<{ name: string; description: string }>;
  connectors: Array<{ name: string; description: string }>;
  prompts: Array<{ name: string; description: string }>;
  agents: Array<{ name: string; description: string }>;
}
export interface StudioLocalPreview {
  previewId: string;
  name: string;
  authoredVersion: string | null;
  generatedReceipt: string | null;
  diagnostics: StudioDiagnostic[];
  incompatible: { minAppVersion: string; appVersion: string } | null;
  description: string;
  files: Array<{ path: string; text: string | null }>;
  components: AgentPluginComponents;
  hookConfinement: "sandboxed" | "user-permissions" | "unavailable";
  treeDigest: string;
  expiresAt: string;
}
const STUDIO_CAPTURE_ERROR_CODES = [
  "capture-stale-object", "capture-drive-changed", "capture-volume-evidence", "capture-remote-target", "capture-metadata-file",
] as const;
type StudioCaptureErrorCode = typeof STUDIO_CAPTURE_ERROR_CODES[number];
export type StudioErrorCode = "invalid-request" | "unavailable" | "connector-changed" | StudioCaptureErrorCode;

export function isStudioCaptureErrorCode(code: StudioErrorCode): code is StudioCaptureErrorCode {
  return STUDIO_CAPTURE_ERROR_CODES.some(candidate => candidate === code);
}

export class StudioCaptureError extends Error {
  constructor(readonly code: StudioCaptureErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
  }
}
export type StudioResult<T> = { ok: true; value: T } | { ok: false; code: StudioErrorCode; message: string };
export function parseStudioResult<T>(value: unknown): StudioResult<T> {
  if (value && typeof value === "object" && "ok" in value) {
    const result = value as StudioResult<T>;
    if (result.ok === true && "value" in result) return result;
    if (result.ok === false && (isStudioCaptureErrorCode(result.code) || result.code === "invalid-request" || result.code === "unavailable" || result.code === "connector-changed") && typeof result.message === "string") return result;
  }
  return { ok: false, code: "unavailable", message: "Studio returned an invalid response" };
}
export interface LocalExecutionReview {
  previewId: string;
  name: string;
  path: string;
  scope: "profile" | "project";
  components: AgentPluginComponents;
  hookConfinement: StudioLocalPreview["hookConfinement"];
  pendingMcp: string[];
  pendingHooks: number[];
}

export interface LocalExtensionReview {
  id: string;
  name: string;
  digest: string;
  version: string;
  active: boolean;
}

export interface LocalExtensionConsent {
  kind: "extension";
  digest: string;
  action: "use" | "restore" | "revoke";
}

export interface LocalContentSourceView {
  id: string;
  scope: "profile" | "project";
  path: string;
  automatic: boolean;
  candidates: string[];
  approvedComponents: LocalApprovedComponent[];
  reviews: LocalExecutionReview[];
  extensionBuilds?: readonly LocalExtensionReview[];
  warning?: string;
}

export interface LocalApprovedComponent {
  pluginId: string;
  packageName: string;
  kind: "hook" | "mcpServer";
  localId: string;
}

export interface PluginStudioApi {
  availableParts(): Promise<StudioResult<StudioAvailableParts>>;
  listDrafts(): Promise<StudioResult<StudioDraft[]>>;
  readDraft(name: string): Promise<StudioResult<StudioDraftView>>;
  writeDraft(request: StudioWriteRequest): Promise<StudioResult<StudioDraftView>>;
  validateDraft(name: string): Promise<StudioResult<StudioDraftView>>;
  connectorCopyPreview(serverId: string): Promise<StudioResult<StudioConnectorCopyPreview>>;
  confirmConnectorCopy(name: string, serverId: string, confirmation: StudioConnectorConfirmation): Promise<StudioResult<StudioDraftView>>;
  importPackage(): Promise<StudioResult<StudioDraftView | null>>;
  reviewDraft(name: string, treeDigest: string): Promise<StudioResult<StudioDraftView>>;
  exportDraft(name: string, projection: boolean): Promise<StudioResult<string | null>>;
  exportInstalled(name: string, projection: boolean): Promise<StudioResult<string | null>>;
  exportToCheckout(name: string): Promise<StudioResult<{ path: string; steps: string[] } | null>>;
  previewInstallFromFile(): Promise<StudioResult<StudioLocalPreview | null>>;
  runLocalDraft(name: string): Promise<StudioResult<LocalContentSourceView>>;
  openLocalAuthoringDirectory(): Promise<StudioResult<null>>;
  approveLocalExecution(previewId: string, componentConsents: (ComponentConsent | LocalExtensionConsent)[]): Promise<StudioResult<LocalContentSourceView[]>>;
  listLocalContent(): Promise<StudioResult<LocalContentSourceView[]>>;
  trustLocalProject(): Promise<StudioResult<LocalContentSourceView[]>>;
  linkLocalFolder(mode: "plugins-and-skills" | "project-skills" | "profile-skills"): Promise<StudioResult<LocalContentSourceView | null>>;
  reloadLocalContent(): Promise<StudioResult<LocalContentSourceView[]>>;
  unlinkLocalFolder(id: string): Promise<StudioResult<LocalContentSourceView[]>>;
  installFromFile(previewId: string, componentConsents: ComponentConsent[]): Promise<StudioResult<{ name: string; version: string; sourceId: null }>>;
}
