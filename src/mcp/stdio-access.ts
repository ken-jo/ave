import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { isIP } from "node:net";
import { openFeatureNamespace } from "../main/storage/feature-namespace.js";
import { canonicalEgressHost, egressDestinationNetwork } from "../permissions/egress-grants.js";
import { aveHome } from "../shared/ave-home.js";
import { isPathWithin } from "../plugins/plugin-storage-containment.js";
import { MCP_ACCESS_AVE_HOME, MCP_ACCESS_FOLDER_MISSING } from "../shared/mcp-error-code.js";
import { isMissingPathError } from "../lib/atomic-file.js";
import { inspectUnlinkedLocalPaths, routeLocality, withLocalityDecision } from "../shared/local-path-io.js";
import { withWindowsPathInspection, withWindowsRuntimePathFacts } from "../shared/windows-boot-path-facts.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import type { McpAccessScope } from "./types.js";

const invalid = () => new Error("invalid-mcp-access: Check the site names and write folders");

export function isMcpAccessScope(value: unknown): value is McpAccessScope {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 3) return false;
  const { sites, deniedSites, folders } = value as Record<string, unknown>;
  return [sites, deniedSites, folders].every(list => Array.isArray(list) && list.length <= 64
    && list.every(entry => typeof entry === "string" && entry.length > 0 && entry.length <= 4096 && !entry.includes("\0")));
}

function siteNames(names: readonly string[]): string[] {
  return [...new Set(names.map(name => {
    const spelling = name.trim();
    if (!/^[\p{L}\p{M}\p{N}.-]+$/u.test(spelling)) throw invalid();
    const host = canonicalEgressHost(spelling);
    if (!host || isIP(host) || !host.includes(".") || egressDestinationNetwork(host) !== "public"
      || host.split(".").some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))) throw invalid();
    return host;
  }))].sort();
}

// Pin every component so a replacement between review and launch cannot inherit the grant.
function directoryPin(path: string): string {
  const rows: string[] = [];
  for (let current = path; ; current = dirname(current)) {
    const stat = lstatSync(current, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || !stat.ino) throw invalid();
    rows.push(`${stat.dev}:${stat.ino}`);
    if (current === dirname(current)) break;
  }
  return sha256Hex(rows.join("/"));
}

function existingPath(path: string): string {
  try { return realpathSync.native(path); }
  catch (cause) {
    if (!isMissingPathError(cause)) throw cause;
    throw new Error(`${MCP_ACCESS_FOLDER_MISSING}: A write folder does not exist`, { cause });
  }
}

function localFolderPath(path: string): string {
  if (!isAbsolute(path)) throw invalid();
  const candidate = resolve(path);
  const physical = existingPath(candidate);
  const home = realpathSync.native(aveHome());
  if (candidate !== physical || physical === parse(physical).root) throw invalid();
  if (isPathWithin(home, physical) || isPathWithin(physical, home)) {
    throw new Error(`${MCP_ACCESS_AVE_HOME}: The Ave data folder, its subfolders and its parent folders cannot be write folders`);
  }
  return physical;
}

export interface McpAccessReceipt {
  readonly trust: string;
  readonly definition: string;
  readonly installation: string;
  readonly key: string;
  readonly scope: McpAccessScope;
  readonly pins: readonly string[];
}

export async function prepareMcpAccess(
  scope: McpAccessScope, trust: string, definition: string, installation: string, previous?: McpAccessReceipt,
): Promise<McpAccessReceipt> {
  if (!isMcpAccessScope(scope)) throw invalid();
  const sites = siteNames(scope.sites);
  const deniedSites = siteNames(scope.deniedSites);
  const requested = [...new Set(scope.folders)];
  const pins = new Map<string, string>();
  if (requested.length) {
    const checked = await withWindowsPathInspection(() => inspectUnlinkedLocalPaths(requested, path => {
      const folder = localFolderPath(path);
      return { folder, pin: directoryPin(folder) };
    }));
    for (const check of checked) {
      if (!check) throw invalid();
      pins.set(check.folder, check.pin);
    }
  }
  const ordered = [...pins].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return { trust, definition, installation,
    key: previous?.definition === definition && previous.installation === installation ? previous.key : randomBytes(16).toString("hex"),
    scope: { sites, deniedSites, folders: ordered.map(([folder]) => folder) },
    pins: ordered.map(([, pin]) => pin) };
}

export function readMcpAccess(stored: string | null): McpAccessReceipt | undefined {
  if (!stored?.startsWith("{")) return;
  const receipt = JSON.parse(stored) as McpAccessReceipt;
  if (!receipt || !/^[a-f0-9]{32}$/u.test(receipt.key) || typeof receipt.trust !== "string"
    || typeof receipt.definition !== "string" || typeof receipt.installation !== "string" || !isMcpAccessScope(receipt.scope)
    || !Array.isArray(receipt.pins) || receipt.pins.length !== receipt.scope.folders.length) throw invalid();
  return receipt;
}

function localFolderIsCurrent(receipt: McpAccessReceipt, path: string, index: number): boolean {
  try { return localFolderPath(path) === path && directoryPin(path) === receipt.pins[index]; }
  catch { return false; }
}

export async function unavailableMcpFolders(receipt: McpAccessReceipt): Promise<readonly string[] | undefined> {
  if (!receipt.scope.folders.length) return;
  const checked = await withWindowsPathInspection(() => inspectUnlinkedLocalPaths(receipt.scope.folders,
    (path, index) => localFolderIsCurrent(receipt, path, index)));
  const folders = receipt.scope.folders.filter((_, index) => !checked[index]);
  return folders.length > 0 ? folders : undefined;
}

// Before the fingerprint of a server whose install page said that it runs without isolation here.
const HOST_START_SHOWN = "host-start-shown:";

export function trustWithHostStartShown(fingerprint: string): string {
  return `${HOST_START_SHOWN}${fingerprint}`;
}

/** Installing was the consent to start this definition without isolation (owner answer 2027-01-01). */
export function isHostStartShown(stored: string | null): boolean {
  return stored?.startsWith(HOST_START_SHOWN) === true;
}

export function mcpTrustValue(stored: string | null): string | null {
  return readMcpAccess(stored)?.trust ?? (isHostStartShown(stored) ? stored?.slice(HOST_START_SHOWN.length) ?? null : stored);
}

// uv keeps an empty `.git` in its source cache. The sandbox refuses every process that creates that name, so the host creates it.
// The server can write its HOME between starts, so a link on the way is left alone.
function seedUvCacheMarker(home: string): void {
  let directory = home;
  for (const name of [".cache", "uv", "sdists-v11"]) {
    directory = join(directory, name);
    if (!lstatSync(directory, { throwIfNoEntry: false })) mkdirSync(directory, { mode: 0o700 });
    if (!lstatSync(directory).isDirectory()) return;
  }
  const marker = join(directory, ".git");
  if (!lstatSync(marker, { throwIfNoEntry: false })) writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
}

export async function openMcpAccess(receipt: McpAccessReceipt, onBlocked: (host: string) => void) {
  const root = realpathSync.native(aveHome());
  const profiles = openFeatureNamespace("mcp-profiles", root, { role: "ordinary" });
  const target = join(profiles.dir, receipt.key, "home");
  const assertParents = () => {
    for (const path of [profiles.dir, dirname(target), target]) {
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (entry && (!entry.isDirectory() || entry.isSymbolicLink())) throw invalid();
    }
  };
  assertParents();
  const home = await profiles.childDir(`${receipt.key}/home`, { assertStillValid: assertParents });
  const pin = directoryPin(home);
  if (await unavailableMcpFolders(receipt) || directoryPin(home) !== pin) throw invalid();
  // Keep this fresh, synchronous decision adjacent to native creation. No inspection grants authority.
  const assertCurrent = () => withWindowsRuntimePathFacts(() => withLocalityDecision(() => {
    if (directoryPin(home) !== pin || receipt.scope.folders.some((path, index) =>
      routeLocality(path) !== "local" || !localFolderIsCurrent(receipt, path, index))) throw invalid();
  }));
  if (process.platform === "darwin") seedUvCacheMarker(home);
  return { home, scope: receipt.scope, assertCurrent, onBlocked };
}

export type McpStdioAccess = Awaited<ReturnType<typeof openMcpAccess>>;
