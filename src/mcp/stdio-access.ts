import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { isIP } from "node:net";
import { openFeatureNamespace } from "../main/storage/feature-namespace.js";
import { canonicalEgressHost, egressDestinationNetwork } from "../permissions/egress-grants.js";
import { aveHome } from "../shared/ave-home.js";
import { bindAveHomeFiles } from "../shared/ave-home-authority.js";
import { isPathWithin } from "../plugins/plugin-storage-containment.js";
import { routeLocality } from "../shared/local-path-io.js";
import { withWindowsRuntimePathFacts } from "../shared/windows-boot-path-facts.js";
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

function folderPath(path: string): string {
  if (!isAbsolute(path) || routeLocality(path) !== "local") throw invalid();
  const candidate = resolve(path);
  const physical = realpathSync.native(candidate);
  const home = realpathSync.native(aveHome());
  if (candidate !== physical || physical === parse(physical).root || isPathWithin(home, physical) || isPathWithin(physical, home)) throw invalid();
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

export function prepareMcpAccess(
  scope: McpAccessScope, trust: string, definition: string, installation: string, previous?: McpAccessReceipt,
): McpAccessReceipt {
  if (!isMcpAccessScope(scope)) throw invalid();
  const folders = withWindowsRuntimePathFacts(() => [...new Set(scope.folders.map(folderPath))].sort());
  return { trust, definition, installation,
    key: previous?.definition === definition && previous.installation === installation ? previous.key : randomBytes(16).toString("hex"),
    scope: { sites: siteNames(scope.sites), deniedSites: siteNames(scope.deniedSites), folders },
    pins: folders.map(directoryPin) };
}

export function readMcpAccess(stored: string | null): McpAccessReceipt | undefined {
  if (!stored?.startsWith("{")) return;
  const receipt = JSON.parse(stored) as McpAccessReceipt;
  if (!receipt || !/^[a-f0-9]{32}$/u.test(receipt.key) || typeof receipt.trust !== "string"
    || typeof receipt.definition !== "string" || typeof receipt.installation !== "string" || !isMcpAccessScope(receipt.scope)
    || !Array.isArray(receipt.pins) || receipt.pins.length !== receipt.scope.folders.length) throw invalid();
  return receipt;
}

function folderIsCurrent(receipt: McpAccessReceipt, path: string, index: number): boolean {
  try { return folderPath(path) === path && directoryPin(path) === receipt.pins[index]; }
  catch { return false; }
}

export function unavailableMcpFolders(receipt: McpAccessReceipt): readonly string[] | undefined {
  const folders = withWindowsRuntimePathFacts(() => receipt.scope.folders.filter((path, index) => !folderIsCurrent(receipt, path, index)));
  return folders.length > 0 ? folders : undefined;
}

export function mcpTrustValue(stored: string | null): string | null {
  return readMcpAccess(stored)?.trust ?? stored;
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
  const assertCurrent = () => withWindowsRuntimePathFacts(() => {
    if (directoryPin(home) !== pin || receipt.scope.folders.some((path, index) => !folderIsCurrent(receipt, path, index))) throw invalid();
  });
  assertCurrent();
  if (process.platform === "darwin") seedUvCacheMarker(home);
  return { home, scope: receipt.scope, assertCurrent, onBlocked };
}

/** A link would hand the server whatever it leads to. Windows holds the folder and checks its identity at the start instead. */
export function assertOwnFolder(path: string): void {
  if (process.platform === "win32") return;
  const home = aveHome();
  if (realpathSync.native(path) !== join(realpathSync.native(home), relative(home, path))) {
    throw new Error(`mcp-folder-linked: ${path} is reached through a link. Put a real folder there, then start the server again`);
  }
}

export async function prepareMcpDataFolder(path: string): Promise<void> {
  await bindAveHomeFiles(path).mkdir(path, { recursive: true, mode: 0o700 });
  assertOwnFolder(path);
}

export type McpStdioAccess = Awaited<ReturnType<typeof openMcpAccess>>;
