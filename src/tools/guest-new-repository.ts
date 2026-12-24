import { posix } from "node:path";
import { repositoryMarkers } from "../permissions/new-repository.js";
import { consumeExecutionGrantForBuiltinToolInvocation, issueBrokeredToolExecutionGrant } from "../permissions/execution-router.js";
import { executeBrokeredWorkloadRequest, type BrokeredWorkloadCapability } from "../workload/runtime.js";
import { WorkloadFileListOutputSchema } from "../workload/protocol.js";
import { inspectPosixShellPermissionPaths } from "./shell-path-policy.js";

const LIST_LIMIT = 1_000;

/** What the guest shows about this command: the folders in which it creates a repository and that hold none yet, and the names it checks out at which nothing lies. */
export async function guestRepositoryFacts(input: {
  capability: BrokeredWorkloadCapability; command: string; cwd: string; executionCwd: string; toolUseId: string; signal?: AbortSignal;
}): Promise<{ holdsNoRepository: (folder: string, bare: boolean) => boolean; isAbsent: (path: string) => boolean }> {
  const asked = new Map<string, { folder: string; bare: boolean }>();
  const checkedOut = new Set<string>();
  const key = (folder: string, bare: boolean) => `${bare ? "bare" : "work-tree"}:${folder}`;
  if (/\bgit\b/u.test(input.command) && /\b(?:init|clone|checkout)\b/u.test(input.command)) {
    inspectPosixShellPermissionPaths(input.command, input.cwd, { dialect: "bash", environment: {}, guestPosixPaths: true, guestCwd: input.cwd,
      holdsNoRepository: (folder, bare) => { asked.set(key(folder, bare), { folder, bare }); return false; },
      everydayGit: { allowed: true, environment: {}, settings: true, absent: (path) => { checkedOut.add(path); return false; } } });
  }
  let calls = 0;
  const listings = new Map<string, Promise<Set<string> | undefined>>();
  /** The folder's own entry names, or undefined when the guest cannot show all of them. */
  const list = (path: string): Promise<Set<string> | undefined> => {
    const known = listings.get(path) ?? readListing(path);
    listings.set(path, known);
    return known;
  };
  const readListing = async (path: string): Promise<Set<string> | undefined> => {
    calls += 1;
    const request = { path, depth: 1, limit: LIST_LIMIT };
    const grant = issueBrokeredToolExecutionGrant({ capability: input.capability, toolName: "list_files", normalizedInput: request,
      cwd: input.executionCwd, toolUseId: `${input.toolUseId.slice(0, 200)}:repository-${calls}` });
    const authority = consumeExecutionGrantForBuiltinToolInvocation({ grant, toolName: "list_files", normalizedInput: request, cwd: input.executionCwd });
    if (authority?.workloadCorrelationAuthority === undefined) return undefined;
    const result = await executeBrokeredWorkloadRequest(input.capability, "file.list", request, authority.workloadCorrelationAuthority, input.signal);
    if (result.isError) return undefined;
    let raw: unknown;
    try { raw = JSON.parse(result.output); } catch { return undefined; }
    const listing = WorkloadFileListOutputSchema.safeParse(raw);
    return !listing.success || listing.data.truncated || listing.data.skippedUnreadable !== undefined ? undefined
      : new Set(listing.data.entries.map((entry) => entry.relativePath));
  };
  /** A folder that cannot be listed holds nothing only when a listed folder above it shows that it is not there. */
  const isAbsent = async (path: string): Promise<boolean> => {
    if (path === "/") return false;
    const parent = posix.dirname(path);
    const names = await list(parent);
    return names === undefined ? isAbsent(parent) : !names.has(posix.basename(path));
  };
  const empty = new Set<string>();
  for (const [name, { folder, bare }] of asked) {
    const names = await list(folder);
    if (names === undefined ? await isAbsent(folder) : repositoryMarkers(bare).every((marker) => !names.has(marker))) empty.add(name);
  }
  const absent = new Set<string>();
  for (const path of checkedOut) if (await isAbsent(path)) absent.add(path);
  return { holdsNoRepository: (folder, bare) => empty.has(key(folder, bare)), isAbsent: (path) => absent.has(path) };
}
