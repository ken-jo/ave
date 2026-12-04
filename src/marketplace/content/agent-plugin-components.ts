import { posix } from "node:path";
import { portableStdioCwd } from "../../mcp/portable-stdio.js";
import { isAgentPluginMcpDiagnostic, MCP_DIAGNOSTIC_MESSAGES, requireMcpSubject, type AgentPluginMcpDiagnostic } from "../../shared/agent-plugin-mcp-diagnostic.js";
import { isAgentPluginMcpServerProjection } from "../catalog/validate.js";
import { sha256Hex } from "../../lib/hex-digest-equal.js";
import { parseAgentFrontmatter } from "../../main/agent-profile-store.js";
import { parsePortableSkill, parseFrontmatterBlock } from "../../main/skill-store.js";
import { discoverPortableMcp, type BundledMcpAuth } from "../../mcp/portable-mcp.js";
import { canonicalStringify } from "../../shared/canonical-json.js";
import { isPortableSkillName } from "../../shared/plugin-skill-selector.js";
import { isAgentPluginComponentLocation, isScopedStudioFolderDenial, type AgentPluginFolderEvidence } from "./agent-plugin-folder-evidence.js";
import { PackageEntryIndex } from "./package-entry-index.js";
import { isStraySkillFile } from "./rules.js";
import type { AgentPluginComponents } from "../catalog/types.js";
import { parseStrictJson } from "../catalog/strict-json.js";
import { MarketplaceError } from "../errors.js";
import { parseAgentPluginManifest, type AgentPluginManifestIdentity } from "../../plugins/agent-plugin-manifest.js";
import { AVE_EXTENSION_NAMESPACE } from "../../plugins/public-contract.js";
import type { AgentPluginRoutineTemplate } from "../../shared/agent-plugin-routine-template.js";
import type { RoutineSchedule, RoutineRepeat } from "../../shared/routines-types.js";
import { isValidCronExpression } from "../../routines/cron-evaluator.js";
import { parseHookConfig } from "../../hooks/hook-config.js";
import { validateSymbolicHookArgv } from "../../plugins/resolve-bundled-argv.js";
import { MAX_CRON_EXPR_LENGTH, MAX_FUTURE_OFFSET_MS, MIN_INTERVAL_MS } from "../../main/routines-store.js";

export interface AgentPluginFile {
  path: string;
  data: Buffer;
  executable?: boolean;
}

const COMPONENT_NAME = /^[a-z][a-z0-9-]{0,62}$/u;
const PROMPT_PATH = /^ai\.agent-connector\.ave\/prompts\/([a-z][a-z0-9-]{0,62})\.md$/u;
const AGENT_PATH = /^ai\.agent-connector\.ave\/agents\/([a-z][a-z0-9-]{0,62})\/AGENTS\.md$/u;


function fail(path: string, reason: string): never {
  throw new MarketplaceError("CONTENT_RULE_VIOLATION", `${path}: ${reason}`);
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(path, "must be an object");
  return value as Record<string, unknown>;
}

function json(bytes: Buffer, path: string): Record<string, unknown> {
  try {
    return record(parseStrictJson(bytes.toString("utf8")), path);
  } catch (error) {
    fail(path, `does not parse: ${(error as Error).message}`);
  }
}

function requiredString(value: unknown, path: string, field: string, max = 200): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) {
    fail(path, `${field} must be a nonempty single-line string`);
  }
  return value as string;
}

function fileDigest(files: readonly AgentPluginFile[]): string {
  return sha256Hex(files.map(({ path, data }) => `${path}\0${sha256Hex(data)}`).sort().join("\n"));
}

function packageFileReferences(value: unknown, files: ReadonlyMap<string, Buffer>, referenced: Set<string>): void {
  if (typeof value === "string") {
    const path = value.startsWith("${PLUGIN_ROOT}/") ? value.slice("${PLUGIN_ROOT}/".length)
      : value.startsWith("./") ? value.slice(2) : null;
    if (path !== null && files.has(path)) referenced.add(path);
  } else if (Array.isArray(value)) {
    for (const part of value) packageFileReferences(part, files, referenced);
  } else if (typeof value === "object" && value !== null) {
    for (const part of Object.values(value)) packageFileReferences(part, files, referenced);
  }
}

function mcpDigest(server: unknown, files: ReadonlyMap<string, Buffer>, executable: ReadonlySet<string> = new Set()): string {
  const referenced = new Set<string>();
  packageFileReferences(server, files, referenced);
  const fileTokens = [...referenced].sort().map((path) => `${path}\0${executable.has(path) ? "x" : "-"}\0${sha256Hex(files.get(path)!)}`);
  return sha256Hex(`${canonicalStringify(server)}\n${fileTokens.join("\n")}`);
}

export function parsePackagePrompt(bytes: Buffer, path: string, basename: string): { kind: "template" | "persona"; name: string } {
  const { fields, block, body } = parseFrontmatterBlock(bytes.toString("utf8"));
  const values = new Map(fields);
  const names = block.split(/\r?\n/u).flatMap((line) => {
    const match = /^([A-Za-z0-9_-]+)\s*:/u.exec(line);
    return match ? [match[1]!] : [];
  });
  if (new Set(names).size !== names.length) fail(path, "duplicate frontmatter field");
  for (const key of values.keys()) if (!["name", "description", "kind", "argumentHint", "ave-origin", "ave-authored-by"].includes(key)) fail(path, `unknown frontmatter field ${key}`);
  const name = requiredString(values.get("name"), path, "name", 63);
  requiredString(values.get("description"), path, "description", 500);
  if (name !== basename || !COMPONENT_NAME.test(name)) fail(path, "name must match the file name");
  const kind = values.get("kind");
  if (kind !== "template" && kind !== "persona") fail(path, "kind must be template or persona");
  if (Buffer.byteLength(body, "utf8") > 8 * 1024 || !body.trim()) fail(path, "body must be nonempty and at most 8 KiB");
  return { name, kind };
}

function routineSchedule(value: unknown, path: string): RoutineSchedule {
  const schedule = record(value, path);
  if (Object.keys(schedule).some((key) => !["at", "repeat"].includes(key))) fail(path, "unknown schedule field");
  const at = schedule.at;
  if (at !== undefined && (typeof at !== "string" || !Number.isFinite(Date.parse(at)))) fail(path, "invalid schedule.at");
  let repeat: RoutineRepeat | undefined;
  if (schedule.repeat !== undefined) {
    const value = record(schedule.repeat, path);
    const kind = value.kind;
    if (kind === "cron") {
      if (Object.keys(value).some((key) => !["kind", "expression"].includes(key))
        || typeof value.expression !== "string" || value.expression.length > MAX_CRON_EXPR_LENGTH
        || !isValidCronExpression(value.expression)) fail(path, "invalid cron repeat");
      repeat = { kind, expression: value.expression as string };
    } else if (kind === "interval") {
      if (Object.keys(value).some((key) => !["kind", "intervalMs"].includes(key))
        || typeof value.intervalMs !== "number" || !Number.isFinite(value.intervalMs)
        || value.intervalMs < MIN_INTERVAL_MS || value.intervalMs > MAX_FUTURE_OFFSET_MS) fail(path, "invalid interval repeat");
      repeat = { kind, intervalMs: value.intervalMs as number };
    } else if (kind === "none" || kind === "daily" || kind === "weekly" || kind === "monthly") {
      if (Object.keys(value).some((key) => key !== "kind")) fail(path, "unknown repeat field");
      repeat = { kind };
    } else fail(path, "invalid repeat kind");
  }
  if (repeat?.kind !== "cron" && at === undefined) fail(path, "non-cron schedule needs at");
  return { ...(at !== undefined ? { at: at as string } : {}), ...(repeat ? { repeat } : {}) };
}

export function parseAgentPluginRoutineTemplates(bytes: Buffer, path = "ai.agent-connector.ave/routines.json"): Array<Omit<AgentPluginRoutineTemplate, "packageName" | "version">> {
  const document = json(bytes, path);
  if (Object.keys(document).some((key) => !["version", "templates"].includes(key))) fail(path, "unknown root field");
  if (document.version !== 1 || !Array.isArray(document.templates) || document.templates.length > 8) {
    fail(path, "needs version 1 and at most eight templates");
  }
  const ids = new Set<string>();
  return document.templates.map((value: unknown) => {
    const entry = record(value, path);
    if (Object.keys(entry).some((key) => !["id", "title", "description", "trigger", "schedule", "execution", "prePrompt", "notificationTitle", "notificationBody", "suggestedScope"].includes(key))) {
      fail(path, "unknown template field");
    }
    const id = requiredString(entry.id, path, "id", 63);
    if (!COMPONENT_NAME.test(id) || ids.has(id)) fail(path, `invalid or repeated id ${id}`);
    ids.add(id);
    const title = requiredString(entry.title, path, "title");
    const description = requiredString(entry.description, path, "description", 1000);
    if (entry.trigger !== "schedule" && entry.trigger !== "shutdown") fail(path, "invalid trigger");
    if (entry.execution !== "llm-session" && entry.execution !== "notification-only") fail(path, "invalid execution");
    const schedule = entry.schedule === undefined ? undefined : routineSchedule(entry.schedule, path);
    if (entry.prePrompt !== undefined && (typeof entry.prePrompt !== "string" || !entry.prePrompt.trim()
      || Buffer.byteLength(entry.prePrompt, "utf8") > 8192 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(entry.prePrompt))) {
      fail(path, "invalid prePrompt");
    }
    if (entry.notificationTitle !== undefined) requiredString(entry.notificationTitle, path, "notificationTitle", 500);
    if (entry.notificationBody !== undefined && (typeof entry.notificationBody !== "string"
      || Buffer.byteLength(entry.notificationBody, "utf8") > 500 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(entry.notificationBody))) {
      fail(path, "invalid notificationBody");
    }
    if (entry.trigger === "schedule" && !schedule) fail(path, "a scheduled template needs schedule");
    if (entry.trigger === "shutdown" && schedule) fail(path, "a shutdown template cannot have schedule");
    if (entry.execution === "llm-session" && entry.prePrompt === undefined) fail(path, "an LLM template needs prePrompt");
    if (entry.execution === "notification-only" && entry.notificationTitle === undefined) fail(path, "a notification template needs notificationTitle");
    const scope = entry.suggestedScope === undefined ? undefined : record(entry.suggestedScope, path);
    if (scope && (Object.keys(scope).some((key) => key !== "pluginIds") || !Array.isArray(scope.pluginIds)
      || !scope.pluginIds.every((item) => typeof item === "string" && /^[a-z][a-z0-9-]*$/u.test(item)))) fail(path, "invalid suggestedScope");
    return {
      id, title, description, trigger: entry.trigger, execution: entry.execution,
      ...(schedule ? { schedule } : {}),
      ...(entry.prePrompt !== undefined ? { prePrompt: entry.prePrompt as string } : {}),
      ...(entry.notificationTitle !== undefined ? { notificationTitle: entry.notificationTitle as string } : {}),
      ...(entry.notificationBody !== undefined ? { notificationBody: entry.notificationBody as string } : {}),
      ...(scope ? { suggestedScope: { pluginIds: scope.pluginIds as string[] } } : {}),
    };
  });
}

function routineTemplates(bytes: Buffer): AgentPluginComponents["routineTemplates"] {
  return parseAgentPluginRoutineTemplates(bytes).map((template) => ({
    id: template.id, title: template.title, trigger: template.trigger, execution: template.execution,
    ...(template.schedule ? { schedule: template.schedule } : {}),
    ...(template.suggestedScope ? { suggestedScope: template.suggestedScope.pluginIds } : {}),
    digest: sha256Hex(canonicalStringify(template)),
  }));
}

function hookComponents(bytes: Buffer, files: ReadonlyMap<string, Buffer>, executable: ReadonlySet<string>): AgentPluginComponents["hooks"] {
  const path = "ai.agent-connector.ave/hooks.json";
  const document = json(bytes, path);
  if (Object.keys(document).some((key) => !["version", "hooks"].includes(key)) || (document.version !== undefined && document.version !== 1)) {
    fail(path, "needs version 1 and a hooks object");
  }
  const groups = record(document.hooks, path);
  for (const [event, blocks] of Object.entries(groups)) {
    if (!Array.isArray(blocks)) fail(path, `${event} must be an array`);
    for (const block of blocks) {
      const item = record(block, path);
      if (Object.keys(item).some((key) => !["matcher", "hooks"].includes(key)) || !Array.isArray(item.hooks)) {
        fail(path, `${event} has an invalid matcher block`);
      }
      for (const handler of item.hooks) {
        const entry = record(handler, path);
        if (entry.type === "http") {
          if (Object.keys(entry).some((key) => !["type", "url", "method", "headers", "timeoutMs"].includes(key))) {
            fail(path, `${event} has an invalid HTTP handler field`);
          }
        } else if (Object.keys(entry).some((key) => !["type", "command", "env", "timeoutMs"].includes(key))
          || !Array.isArray(entry.command) || !entry.command.every((part: unknown) => typeof part === "string")) {
          fail(path, `${event} requires argv command handlers`);
        }
      }
    }
  }
  const parsed = parseHookConfig(document, { bundled: true });
  if (parsed.errors.length || parsed.warnings.length) fail(path, [...parsed.errors, ...parsed.warnings].join("; "));
  return parsed.entries.map((entry) => {
    if (entry.handlerType === "http") {
      return {
        event: entry.event, ...(entry.matcher ? { matcher: entry.matcher } : {}),
        command: [], handlerType: "http" as const, http: entry.http,
        timeoutMs: entry.timeoutMs,
        digest: mcpDigest({ event: entry.event, matcher: entry.matcher ?? null, http: entry.http, timeoutMs: entry.timeoutMs }, files, executable),
      };
    }
    try { validateSymbolicHookArgv([...entry.command, ...Object.values(entry.env ?? {})], `${path} ${entry.id}`); }
    catch (error) { fail(path, (error as Error).message); }
    for (const token of [...entry.command, ...Object.values(entry.env ?? {})]) {
      const name = token.startsWith("./") ? token.slice(2)
        : token.startsWith("${PLUGIN_ROOT}/") ? token.slice("${PLUGIN_ROOT}/".length) : null;
      if (name !== null && !files.has(name)) fail(path, `${entry.id} references missing package file ${name}`);
    }
    return {
      event: entry.event,
      ...(entry.matcher ? { matcher: entry.matcher } : {}),
      command: entry.command,
      ...(entry.env ? { env: entry.env } : {}),
      timeoutMs: entry.timeoutMs,
      digest: mcpDigest({ event: entry.event, matcher: entry.matcher ?? null, command: entry.command, env: entry.env ?? null, timeoutMs: entry.timeoutMs }, files, executable),
    };
  });
}

const COMPONENT_MESSAGES = {
  "wrong-kind": "Component location has the wrong kind",
  "excluded-link": "Component link was excluded",
  "excluded-special": "Component entry is not materializable",
  "stray-skill-file": "File is directly under skills/ and was ignored during discovery",
  "invalid-skill-format": "invalid SKILL.md encoding or YAML",
  "invalid-skill-frontmatter": "invalid SKILL.md frontmatter",
  "invalid-skill-body": "invalid SKILL.md body",
} as const;

interface DiscoveryDiagnostic {
  reason: keyof typeof COMPONENT_MESSAGES;
  stage: "capture" | "discovery";
  subject: string;
  packageName: string;
  severity: "warning";
  captureReason?: string;
  consequence?: string;
}

type ComponentDiagnostic = DiscoveryDiagnostic | AgentPluginMcpDiagnostic;

export function toMcpDiscoveryDiagnostic(item: ComponentDiagnostic): AgentPluginMcpDiagnostic | undefined {
  const { packageName, subject, stage, reason, severity } = item;
  const diagnostic = { packageName, subject, stage, reason, severity };
  return isAgentPluginMcpDiagnostic(diagnostic) ? diagnostic : undefined;
}

export function agentPluginDiagnosticMessage(diagnostic: ComponentDiagnostic): string {
  if (diagnostic.stage === "discovery" && toMcpDiscoveryDiagnostic(diagnostic)
    && Object.hasOwn(MCP_DIAGNOSTIC_MESSAGES.discovery, diagnostic.reason)) {
    return MCP_DIAGNOSTIC_MESSAGES.discovery[diagnostic.reason as keyof typeof MCP_DIAGNOSTIC_MESSAGES.discovery];
  }
  if (diagnostic.stage === "connection" || diagnostic.stage === "preparation") throw new Error("Unexpected runtime diagnostic in package discovery");
  const message = COMPONENT_MESSAGES[diagnostic.reason as keyof typeof COMPONENT_MESSAGES];
  if (!("consequence" in diagnostic)) return message;
  return diagnostic.consequence ? `${message} (${diagnostic.captureReason ?? "special-file"}). ${diagnostic.consequence}` : message;
}

function discoverSkills(
  files: readonly AgentPluginFile[],
  map: ReadonlyMap<string, Buffer>,
  evidence: AgentPluginFolderEvidence | undefined,
  report: (subject: string, reason: DiscoveryDiagnostic["reason"], stage?: DiscoveryDiagnostic["stage"], path?: string) => void,
): AgentPluginComponents["skills"] {
  const directories = new Set(evidence?.directories);
  const candidates = new Set<string>();
  for (const { path } of files) {
    const match = /^skills\/([^/]+)\/SKILL\.md(?:\/|$)/u.exec(path);
    if (!match?.[1]) continue;
    candidates.add(match[1]);
    if (match[0].endsWith("/")) directories.add(match[0].slice(0, -1));
  }
  for (const path of directories) {
    const match = /^skills\/([^/]+)\/SKILL\.md$/u.exec(path);
    if (match?.[1]) candidates.add(match[1]);
  }
  const skills: AgentPluginComponents["skills"] = [];
  let ordinal = 0;
  for (const name of [...candidates].sort()) {
    ordinal += 1;
    const root = `skills/${name}/`;
    const path = `${root}SKILL.md`;
    const subject = isPortableSkillName(name) ? path : `skills/#${ordinal}/SKILL.md`;
    if (directories.has(path)) {
      report(subject, "wrong-kind", "discovery", path);
      continue;
    }
    const entry = map.get(path);
    if (!entry) throw new Error("Discovered skill entry is missing from the package");
    const parsed = parsePortableSkill(entry, name);
    if (!parsed.ok) {
      report(subject, parsed.reason, "discovery", path);
      continue;
    }
    const group = files.filter((file) => file.path.startsWith(root))
      .map((file) => ({ path: file.path.slice(root.length), data: file.data }));
    skills.push({ name, hasScripts: group.some((file) => file.path.startsWith("scripts/")), digest: fileDigest(group) });
  }
  return skills;
}

/** Strict entry point for authored or pinned packages. */
export function deriveAgentPluginComponents(files: readonly AgentPluginFile[], expected: AgentPluginManifestIdentity = {}, evidence?: AgentPluginFolderEvidence): AgentPluginComponents {
  return requireAgentPluginDiscovery(files, expected, evidence).components;
}

export function requireAgentPluginDiscovery(files: readonly AgentPluginFile[], expected: AgentPluginManifestIdentity, evidence?: AgentPluginFolderEvidence) {
  const result = discoverAgentPluginComponents(files, expected, evidence);
  const first = result.diagnostics[0];
  if (first) fail(first.subject, agentPluginDiagnosticMessage(first));
  return result;
}

export function windowsStudioMcpPaths(server: { command: string; cwd?: string }) {
  const selection = portableStdioCwd(server.cwd);
  const cwd = selection.root === "package" && !selection.expands
    ? posix.normalize(selection.suffix).replace(/\/$/u, "") : ".";
  return {
    command: server.command.startsWith("./") ? server.command.slice(2) : undefined,
    cwd: cwd === "." ? undefined : cwd,
  };
}

/** Remove only claims made unusable by a Windows Studio folder refusal. */
export function projectWindowsStudioComponents<T extends AgentPluginFile>(files: readonly T[], evidence: AgentPluginFolderEvidence) {
  const omitted = evidence.omissions.filter(isScopedStudioFolderDenial);
  const pathKey = (path: string) => path.normalize("NFC").toLowerCase();
  const isDenied = (path: string) => {
    const key = pathKey(path);
    return omitted.some(entry => {
      const prefix = pathKey(entry.path);
      return key === prefix || key.startsWith(`${prefix}/`);
    });
  };
  const isSkillDenied = (name: string) => isDenied(`skills/${name}/SKILL.md`);
  const removedServers = new Set<string>();
  const mcpDenied = isDenied("mcp.json");
  let capturedSubjects: ReadonlyMap<string, string> | undefined;
  if (!omitted.length) return { files, isSkillDenied, mcpDenied, removedServers, capturedSubjects };

  const manifestFile = files.find(file => file.path === "plugin.json");
  const mcpFile = files.find(file => file.path === "mcp.json");
  const manifest = manifestFile && parseAgentPluginManifest(manifestFile.data);
  const auth = manifest?.extensions?.[AVE_EXTENSION_NAMESPACE]?.mcpAuth as BundledMcpAuth | undefined;
  let mcpBytes: Buffer | undefined;
  if (mcpFile) {
    const discovery = discoverPortableMcp(mcpFile.data, auth ?? {});
    for (const [name, server] of Object.entries(discovery.ok ? discovery.projected : {})) {
      if (server.transport !== "stdio") continue;
      const { command, cwd } = windowsStudioMcpPaths(server);
      if (!(command && isDenied(command)) && !(cwd && isDenied(cwd))) continue;
      removedServers.add(name);
    }
    if (discovery.ok && removedServers.size) {
      capturedSubjects = discovery.subjects;
      const document = parseStrictJson(mcpFile.data.toString("utf8"), { inertPrototypeKeys: true }) as { mcpServers: Record<string, unknown> };
      for (const name of removedServers) delete document.mcpServers[name];
      mcpBytes = Buffer.from(JSON.stringify(document));
    }
  }
  let manifestBytes: Buffer | undefined;
  if (manifestFile && auth && (mcpDenied || Object.keys(auth).some(name => removedServers.has(name)))) {
    // The original manifest is validated above. Preserve fields outside the affected auth declarations.
    const original = json(manifestFile.data, "plugin.json");
    const own = (original.extensions as Record<string, Record<string, unknown>>)[AVE_EXTENSION_NAMESPACE];
    if (!own) throw new Error("Missing validated auth extension");
    const declarations = Object.fromEntries(Object.entries(auth).filter(([name]) => !mcpDenied && !removedServers.has(name)));
    if (Object.keys(declarations).length) own.mcpAuth = declarations;
    else delete own.mcpAuth;
    manifestBytes = Buffer.from(JSON.stringify(original));
  }
  const projected = files.flatMap(file => {
    const skill = /^skills\/([^/]+)\//u.exec(file.path)?.[1];
    if (skill && isSkillDenied(skill)) return [];
    const data = file === manifestFile ? manifestBytes : file === mcpFile ? mcpBytes : undefined;
    return [data ? { ...file, data } : file];
  });
  return { files: projected, isSkillDenied, mcpDenied, removedServers, capturedSubjects };
}

/** Read only captured package bytes and their structural evidence. */
export function discoverAgentPluginComponents(
  files: readonly AgentPluginFile[],
  expected: AgentPluginManifestIdentity = {},
  evidence?: AgentPluginFolderEvidence,
  projectSkips = false,
  recognizedManifest?: ReturnType<typeof parseAgentPluginManifest>,
  capturedSubjects?: ReadonlyMap<string, string>,
): { components: AgentPluginComponents; diagnostics: ComponentDiagnostic[]; skipped: ReadonlySet<string>; manifest: ReturnType<typeof parseAgentPluginManifest>; mcpSubjects: Record<string, string> } {
  const index = new PackageEntryIndex();
  for (const path of evidence?.directories ?? []) index.add(path, "directory");
  for (const { path } of evidence?.omissions ?? []) index.add(path, "excluded");
  for (const { path } of files) index.add(path, "file");
  const map = new Map(files.map((file) => [file.path, file.data]));
  const manifestBytes = map.get("plugin.json");
  if (!manifestBytes) fail("plugin.json", "is missing");
  let manifest: ReturnType<typeof parseAgentPluginManifest>;
  try { manifest = recognizedManifest ?? parseAgentPluginManifest(manifestBytes, expected); }
  catch (error) { fail("plugin.json", (error as Error).message); }
  const own = manifest.extensions?.["ai.agent-connector.ave"];
  const auth = (own?.mcpAuth ?? {}) as BundledMcpAuth;
  const diagnostics: ComponentDiagnostic[] = [];
  const skipped = new Set<string>();
  const report = (subject: string, reason: DiscoveryDiagnostic["reason"], stage: DiscoveryDiagnostic["stage"] = "discovery", path = subject) => {
    skipped.add(path);
    diagnostics.push({ subject, reason, stage, packageName: manifest.name, severity: "warning" });
  };
  for (const [ordinal, { path, kind, reason }] of (evidence?.omissions ?? []).entries()) {
    if (!projectSkips && !isAgentPluginComponentLocation(path)) throw new Error("Excluded entry is outside the component locations");
    const [, child, entry] = path.split("/");
    const subject = path.startsWith("skills/")
      ? child && isPortableSkillName(child)
        ? `skills/${child}${entry === "SKILL.md" ? "/SKILL.md" : ""}`
        : `skills/#${ordinal + 1}`
      : projectSkips ? path : path === "skills" ? path : "mcp.json";
    report(projectSkips ? path : subject, kind === "link" ? "excluded-link" : "excluded-special", "capture", path);
    if (projectSkips) {
      const diagnostic = diagnostics.at(-1)! as DiscoveryDiagnostic;
      if (reason) diagnostic.captureReason = reason;
      if (path === "skills") diagnostic.consequence = "skills disabled";
      else if (/^skills\/[^/]+(?:\/SKILL\.md)?$/u.test(path)) diagnostic.consequence = "skill skipped";
      else if (path === "mcp.json") diagnostic.consequence = "MCP servers disabled";
      else if (path === "ai.agent-connector.ave") diagnostic.consequence = "prompts, agents, hooks and routines disabled";
      else if (path === "ai.agent-connector.ave/prompts") diagnostic.consequence = "prompts disabled";
      else if (path === "ai.agent-connector.ave/agents") diagnostic.consequence = "agents disabled";
      else if (path === "ai.agent-connector.ave/hooks.json") diagnostic.consequence = "hooks disabled";
      else if (path === "ai.agent-connector.ave/routines.json") diagnostic.consequence = "routines disabled";
      else if (PROMPT_PATH.test(path)) diagnostic.consequence = "prompt skipped";
      else if (AGENT_PATH.test(path)) diagnostic.consequence = "agent skipped";
      else diagnostic.consequence = "entry excluded";
    }
  }
  if (map.has("skills")) report("skills", "wrong-kind");
  const skills = discoverSkills(files, map, evidence, report);
  for (const [index, path] of files.map((file) => file.path).filter(isStraySkillFile).sort().entries()) {
    report(path.length <= 128 ? path : `skills/#${index + 1}`, "stray-skill-file", "discovery", path);
  }
  if (evidence?.directories.includes("mcp.json") || files.some(({ path }) => path.startsWith("mcp.json/"))) {
    report("mcp.json", "wrong-kind");
  }
  const removed = new Set(skipped);
  for (const path of skipped) {
    if (/^skills\/[^/]+\/SKILL\.md$/u.test(path)) removed.add(path.slice(0, -"/SKILL.md".length));
  }
  const excluded = [...removed];
  const kept = projectSkips ? files.filter(({ path }) => !excluded.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))) : files;
  if (projectSkips) {
    map.clear();
    for (const { path, data } of kept) map.set(path, data);
  }
  const executable = new Set(kept.filter((file) => file.executable === true).map((file) => file.path));
  const prompts: AgentPluginComponents["prompts"] = [];
  const agents: AgentPluginComponents["agents"] = [];
  for (const file of kept) {
    const promptMatch = PROMPT_PATH.exec(file.path);
    if (promptMatch) prompts.push({ ...parsePackagePrompt(file.data, file.path, promptMatch[1]!), digest: sha256Hex(file.data) });
    const agentMatch = AGENT_PATH.exec(file.path);
    if (agentMatch) {
      let parsed: ReturnType<typeof parseAgentFrontmatter>;
      try { parsed = parseAgentFrontmatter(file.data.toString("utf8")); }
      catch (error) { fail(file.path, `invalid frontmatter: ${(error as Error).message}`); }
      if (parsed.fm.name !== agentMatch[1] || !parsed.body.trim()
        || Buffer.byteLength(parsed.body.trim(), "utf8") > 16 * 1024) fail(file.path, "invalid agent name or body");
      agents.push({ name: agentMatch[1]!, digest: sha256Hex(file.data) });
    }
  }
  prompts.sort((a, b) => a.name.localeCompare(b.name));
  agents.sort((a, b) => a.name.localeCompare(b.name));
  const mcpServers = Object.create(null) as AgentPluginComponents["mcpServers"];
  const acceptedAuth = Object.create(null) as BundledMcpAuth;
  const mcpSubjects = Object.create(null) as Record<string, string>;
  const reportMcp = (subject: string, reason: keyof typeof MCP_DIAGNOSTIC_MESSAGES.discovery) =>
    diagnostics.push({ subject, reason, stage: "discovery", packageName: manifest.name, severity: "warning" });
  if (!skipped.has("mcp.json")) {
    const discovery = discoverPortableMcp(map.get("mcp.json"), auth, capturedSubjects);
    if (!discovery.ok) reportMcp("mcp.json", discovery.reason);
    else {
      for (const { subject, reason } of discovery.failures) reportMcp(subject, reason);
      for (const [name, server] of Object.entries(discovery.projected)) {
        const subject = requireMcpSubject(discovery.subjects, name);
        if (server.transport === "stdio" && server.command.startsWith("./")) {
          const commandPath = server.command.slice(2);
          if (!commandPath.startsWith("server/") || !map.has(commandPath)) {
            reportMcp(subject, "package-command");
            continue;
          }
        }
        const entry = { ...server, digest: mcpDigest(server, map, executable) };
        if (!isAgentPluginMcpServerProjection(entry)) {
          reportMcp(subject, "host-limit");
          continue;
        }
        mcpServers[name] = entry;
        mcpSubjects[name] = subject;
        const binding = Object.hasOwn(auth, name) ? auth[name] : undefined;
        if (binding) acceptedAuth[name] = binding;
      }
    }
  }
  const routineBytes = map.get("ai.agent-connector.ave/routines.json");
  const hookBytes = map.get("ai.agent-connector.ave/hooks.json");
  return {
    diagnostics, skipped: removed, manifest, mcpSubjects,
    components: {
      skills, mcpServers,
      ...(Object.keys(acceptedAuth).length > 0 ? { mcpAuth: acceptedAuth } : {}),
      prompts, agents,
      routineTemplates: routineBytes ? routineTemplates(routineBytes) : [],
      hooks: hookBytes ? hookComponents(hookBytes, map, executable) : [],
    },
  };
}
