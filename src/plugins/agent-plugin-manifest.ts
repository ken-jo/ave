import portableSchema from "../../schemas/agent-plugins-manifest.schema.json" with { type: "json" };
import manifestSchema from "../../schemas/plugin-manifest.schema.json" with { type: "json" };
import type { ValidateFunction } from "ajv";
import * as Ajv2020Module from "ajv/dist/2020.js";
import { createLogger } from "../lib/logger.js";
import { parseStrictJson } from "../marketplace/catalog/strict-json.js";
import { isRecord } from "../shared/is-record.js";
import { resolveAddFormats, resolveAjv, type AjvCtor } from "./config-schema.js";
import { AGENT_PLUGINS_SCHEMA_URL, AVE_EXTENSION_NAMESPACE, foreignManifestTopLevelFields, type AgentPluginPackageManifest } from "./public-contract.js";
import { hasProcessEntry } from "./process-entry.js";

export const portablePluginNameSchema = portableSchema.properties.name;
const PORTABLE_NAME = new RegExp(portablePluginNameSchema.pattern, "u");
const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/u;
const STABLE_VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u;

export function isPortablePluginName(value: unknown): value is string {
  return typeof value === "string" && value.length <= portablePluginNameSchema.maxLength && PORTABLE_NAME.test(value);
}

/** Encode one storage segment for both payload and runtime data directories. */
export function agentPluginStorageName(name: string): string {
  if (!isPortablePluginName(name)) throw new Error(`Invalid agent plugin package name ${name}`);
  return process.platform === "win32" && WINDOWS_DEVICE_NAME.test(name) ? `_${name}` : name;
}

/** Present only when the host generated a local tree receipt. Null records an omitted version. */
export interface AgentPluginReceiptProvenance {
  authoredVersion?: string | null;
}

export function isStableAgentPluginVersion(version: string | undefined): version is string {
  return version !== undefined && version.length <= 128 && STABLE_VERSION.test(version);
}

/** A local receipt can identify a revision even when the authored version is absent or opaque. */
export function localAgentPluginVersion(version: string | undefined, treeSha256: string): string {
  return isStableAgentPluginVersion(version)
    ? version
    : `0.0.0+t${treeSha256}`;
}

export function hostManifestValidator(): ValidateFunction {
  return validators().host;
}

const log = createLogger("agent-plugin-manifest");
const AVE_NAMESPACE_REF = `${manifestSchema.$id}#/properties/extensions/properties/${AVE_EXTENSION_NAMESPACE}`;

function compileValidators() {
  const Ajv = resolveAjv();
  const host = new Ajv({ strict: true, strictRequired: false, allErrors: true, allowUnionTypes: true });
  resolveAddFormats()(host);
  const hostManifest = host.compile(manifestSchema);
  const Ajv2020 = (Ajv2020Module.default ?? Ajv2020Module) as unknown as AjvCtor;
  const portable = new Ajv2020({ strict: true }).compile(portableSchema);
  return {
    portable,
    ave: host.compile({
      type: "object",
      properties: {
        extensions: { type: "object", properties: { [AVE_EXTENSION_NAMESPACE]: { $ref: AVE_NAMESPACE_REF } } },
      },
    }),
    host: hostManifest,
  };
}

let compiled: ReturnType<typeof compileValidators> | undefined;

function validators() {
  compiled ??= compileValidators();
  return compiled;
}

export interface AgentPluginManifestIdentity {
  name?: string;
  version?: string;
  minAppVersion?: string;
  /** Repository authoring validates the original document. */
  publisher?: boolean;
  localTreeSha256?: string;
  requirePublishedMetadata?: boolean;
  onIgnoredField?: IgnoredFieldReporter;
}

function assertSchema(validate: ValidateFunction, document: unknown): void {
  if (validate(document)) return;
  const error = validate.errors?.[0];
  const field = error?.keyword === "additionalProperties" ? String(error.params.additionalProperty) : (error?.instancePath || "/");
  throw new Error(`plugin.json ${field}: ${error?.message ?? "invalid manifest"}`);
}

export function readManifestDocument(bytes: Buffer | string): unknown {
  return parseStrictJson(Buffer.isBuffer(bytes) ? bytes.toString("utf8") : bytes, { inertPrototypeKeys: true });
}

type IgnoredFieldReporter = (path: string, message: string) => void;

/** Keep the authored document separate from the fields the host understands. */
export function projectManifestDocument(document: unknown, onIgnoredField?: IgnoredFieldReporter): Record<string, unknown> {
  if (!isRecord(document)) throw new Error("plugin.json must be an object");
  if (!Object.hasOwn(document, "$schema") || document.$schema !== AGENT_PLUGINS_SCHEMA_URL) {
    throw new Error(`plugin.json $schema must be "${AGENT_PLUGINS_SCHEMA_URL}"`);
  }
  const foreign = foreignManifestTopLevelFields(document);
  for (const key of foreign) {
    log.warn(`plugin.json: ignoring unknown top-level field ${key}`);
    onIgnoredField?.(`plugin.json.${key}`, "Ignoring unknown top-level field");
  }
  const known = Object.fromEntries(Object.entries(document).filter(([key]) => key !== "extensions" && !foreign.includes(key)));
  if (isRecord(document.extensions)) {
    for (const key of Object.keys(document.extensions)) {
      if (key !== AVE_EXTENSION_NAMESPACE) {
        log.warn(`plugin.json: ignoring unknown extensions namespace ${key}`);
        onIgnoredField?.(`plugin.json.extensions.${key}`, "Ignoring unknown extensions namespace");
      }
    }
    if (Object.hasOwn(document.extensions, AVE_EXTENSION_NAMESPACE)) {
      const own = document.extensions[AVE_EXTENSION_NAMESPACE];
      known.extensions = { [AVE_EXTENSION_NAMESPACE]: isRecord(own) ? { ...own } : own };
    }
  } else if (Object.hasOwn(document, "extensions")) {
    log.warn("plugin.json: ignoring non-object extensions");
    onIgnoredField?.("plugin.json.extensions", "Ignoring non-object extensions");
  }
  return known;
}

export function validateManifestCore(projected: Record<string, unknown>): void {
  const { extensions: _extensions, ...core } = projected;
  assertSchema(validators().portable, core);
}

function manifestDeclaresExtension(projected: Record<string, unknown>): boolean {
  const own = isRecord(projected.extensions) ? projected.extensions[AVE_EXTENSION_NAMESPACE] : undefined;
  return hasProcessEntry(projected) || (isRecord(own) && Object.hasOwn(own, "entry"));
}

export function validatePluginManifestShape(bytes: Buffer | string, onIgnoredField?: IgnoredFieldReporter) {
  const document = readManifestDocument(bytes);
  const projected = projectManifestDocument(document, onIgnoredField);
  validateManifestCore(projected);
  const executable = manifestDeclaresExtension(projected);
  assertSchema(executable ? validators().host : validators().ave, projected);
  return { document, projected: projected as Record<string, unknown> & Pick<AgentPluginPackageManifest, "name" | "version" | "description">, executable };
}

export function parseAgentPluginManifest(bytes: Buffer | string, expected: AgentPluginManifestIdentity = {}): AgentPluginPackageManifest {
  return projectAgentPluginManifest(validatePluginManifestShape(bytes, expected.onIgnoredField), expected);
}

/** Finish identity checks using the manifest shape already read during kind selection. */
export function projectAgentPluginManifest(
  { document, projected, executable }: ReturnType<typeof validatePluginManifestShape>,
  expected: AgentPluginManifestIdentity = {},
): AgentPluginPackageManifest {
  if (executable) throw new Error("plugin.json declares an extension process");
  if (expected.publisher) {
    assertSchema(validators().portable, document);
    assertSchema(validators().host, document);
  }
  if (expected.name !== undefined && projected.name !== expected.name) throw new Error(`plugin.json name ${projected.name} differs from ${expected.name}`);
  if (expected.version !== undefined) {
    const version = expected.localTreeSha256 === undefined ? projected.version : localAgentPluginVersion(projected.version, expected.localTreeSha256);
    if (version !== expected.version) throw new Error(`plugin.json version ${version} differs from ${expected.version}`);
    if (expected.localTreeSha256 === undefined && expected.requirePublishedMetadata !== false) {
      if (!projected.description?.trim()) throw new Error("plugin.json needs description for marketplace installation");
      assertSchema(validators().host, projected);
    }
  }
  const manifest = projected as unknown as AgentPluginPackageManifest;
  const declaredMinimum = manifest.extensions?.[AVE_EXTENSION_NAMESPACE]?.requires?.minAppVersion;
  if (expected.minAppVersion !== undefined && declaredMinimum !== undefined && declaredMinimum !== expected.minAppVersion) {
    throw new Error("plugin.json requires.minAppVersion differs from the descriptor");
  }
  return manifest;
}
