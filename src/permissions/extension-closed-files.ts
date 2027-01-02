import { createLogger } from "../lib/logger.js";
import { requireEnforceable } from "./admitted-obligation.js";
import { atOrUnder } from "./closed-file-folders.js";
import { MXC_FRAME_MAX_BYTES } from "./mxc-extension-protocol.js";
import { admitMxcFilesystem, type MxcFilesystemGrants, type MxcRankedPath } from "./mxc-windows.js";
import { buildPolicyModel, isPolicyFloorRow, isPolicyGrantRow, type PolicyGrantRow, type PolicyModel } from "./policy-model.js";
import { resolvePathForPolicy } from "./sensitive-paths.js";
import { closedPathKey, type StartFileDenies } from "./rules/scoped-rule-matcher.js";
import { closeWindowsFiles, WindowsClosedFilesRefusal, type WindowsClosedFiles } from "./windows-closed-files.js";

const log = createLogger("extension-closed-files");

/** What the places of patterns may take of the start message. The environment and the folders need the rest. */
const START_MESSAGE_ROOM = MXC_FRAME_MAX_BYTES / 2;

interface AskedFolders {
  readonly allowRead: readonly string[];
  readonly allowWrite: readonly string[];
  readonly floorPierces: readonly string[];
}

/** The closed files of one start of an extension, worker or server on Windows. */
interface ExtensionClosedFiles {
  readonly closed: WindowsClosedFiles;
  /** The start's folders without what the rules cover whole, and with the closed places in the rest. */
  apply(model: PolicyModel, closed: WindowsClosedFiles): PolicyModel;
}

/** Nothing without a rule: such a start stays as it is. */
export async function closeExtensionFiles({ rules, own }: StartFileDenies, asked: AskedFolders, signal = new AbortController().signal): Promise<ExtensionClosedFiles | undefined> {
  if (rules.length === 0) return undefined;
  const closed = await closeWindowsFiles({ denies: rules, secretsClosedIn: undefined, own, ...asked, signal, room: START_MESSAGE_ROOM });
  if (closed.foundBeyondLimit !== undefined) log.warn({ found: closed.foundBeyondLimit, held: closed.rows.length }, "saved patterns are held in part");
  const open = new Set([...closed.allowRead, ...closed.allowWrite, ...closed.floorPierces]), writable = new Set(closed.allowWrite);
  const withoutRead = [...asked.allowRead, ...asked.allowWrite, ...asked.floorPierces].filter(path => !open.has(path)).map(path => resolvePathForPolicy(path));
  const withoutWrite = asked.allowWrite.filter(path => !writable.has(path)).map(path => resolvePathForPolicy(path));
  const ownFolders = own.map(path => resolvePathForPolicy(path));
  const inOne = (path: string, roots: readonly string[]): boolean => roots.some(root => atOrUnder(path, root));
  const left = (row: PolicyGrantRow): readonly PolicyGrantRow[] => {
    const path = resolvePathForPolicy(row.path);
    if (inOne(path, ownFolders)) return [row];
    if (inOne(path, withoutRead)) return [];
    return [row.access === "rw" && inOne(path, withoutWrite) ? { ...row, access: "ro" } : row];
  };
  return {
    closed,
    apply: (model, { rows }) => {
      const grants = model.rows.filter(isPolicyGrantRow).flatMap(left);
      const of = (reason: PolicyGrantRow["reason"]): PolicyGrantRow[] => grants.filter(row => row.reason === reason);
      return buildPolicyModel({
        floors: [...model.rows.filter(isPolicyFloorRow), ...rows], userGrants: of("user-grant"),
        extensionManifests: [...of("extension-manifest"), ...of("floor-pierce")], launchGrants: of("launch-grant"),
      });
    },
  };
}

const everyPath = ({ readwrite, readonly, denied }: MxcFilesystemGrants): readonly string[] => [...readwrite, ...readonly, ...denied];

interface RankedFilesystem {
  readonly grants: MxcFilesystemGrants;
  readonly rows: readonly MxcRankedPath[];
}

/**
 * What the container gives the start, and the same as if no rule were saved. The check of denies below a folder that can be written goes by the
 * second one, so it still refuses for every deny of another source, also at a place that a saved rule closes as well.
 */
export function rankExtensionFilesystem(model: PolicyModel, files: ExtensionClosedFiles | undefined, rank: (model: PolicyModel) => RankedFilesystem): RankedFilesystem & {
  readonly beforeSavedRules: RankedFilesystem;
  /** Paths whose every row was made from a saved rule. One that anything else names too is not among them. */
  readonly closedBySavedRules: readonly string[];
  /** What must not lie below a folder that another running holder may write: everything but the paths that only saved rules close. */
  readonly heldApart: readonly string[];
} {
  const beforeSavedRules = rank(model);
  if (files === undefined) return { ...beforeSavedRules, beforeSavedRules, closedBySavedRules: [], heldApart: everyPath(beforeSavedRules.grants) };
  const ranked = withPlacesTaken(files.closed, closed => rank(files.apply(model, closed)));
  const others = new Set(ranked.rows.filter(({ obligation }) => obligation.origin.savedRule !== true).map(({ path }) => closedPathKey(path)));
  const closedBySavedRules = [...new Set(ranked.rows.map(({ path }) => path))].filter(path => !others.has(closedPathKey(path)));
  // A folder that a saved rule closes can hold a protected place. It gets no entry of its own then, but it still counts here.
  const heldApart = [...new Set([...everyPath(beforeSavedRules.grants), ...everyPath(ranked.grants).filter(path => !closedBySavedRules.includes(path))])];
  return { ...ranked, beforeSavedRules, closedBySavedRules, heldApart };
}

/**
 * `observe` with the closed places that the container can take. One it cannot take stops the start by the name of its rule, but for one that lies
 * outside every folder of the start: that one is not open anyway and is left out.
 */
export function withPlacesTaken<T>(closed: WindowsClosedFiles, observe: (closed: WindowsClosedFiles) => T): T {
  try { return observe(closed); }
  catch (error) {
    const unheld = new Set(closed.rows.flatMap((row, index) => {
      if (closed.closed[index]?.rule === undefined) return [];
      try {
        requireEnforceable(admitMxcFilesystem(buildPolicyModel({ floors: [row], userGrants: [], extensionManifests: [], launchGrants: [] })));
        return [];
      } catch { return [index]; }
    }));
    if (unheld.size === 0) throw error;
    const stopping = closed.closed.flatMap(({ rule, outside }, index) => rule !== undefined && outside !== true && unheld.has(index) ? [rule] : []);
    if (stopping.length > 0) throw WindowsClosedFilesRefusal.ofRules(stopping, error);
    const taken = (_: unknown, index: number): boolean => !unheld.has(index);
    return observe({ ...closed, rows: closed.rows.filter(taken), closed: closed.closed.filter(taken) });
  }
}
