import { win32 } from "node:path";
import {
  isWindowsDacl,
  isWindowsPathComponentFacts,
  type WindowsDacl,
  type WindowsPathComponentFacts,
  windowsObjectKey,
  windowsPathKey,
} from "../shared/windows-path-facts.js";
import type { AdmittedObligation } from "./admitted-obligation.js";
import { MxcImagePathUnverifiedError, MxcInstallAclWeakError, MxcProcessContractError } from "./mxc-extension-errors.js";
import { mxcReleaseGateWritableByOthers } from "./mxc-install-acl.js";
import { parseMxcInstallImagePath } from "./mxc-install-image-path.js";

export interface MxcHeldReadOperand {
  readonly path: string;
  readonly content: boolean;
}

interface MxcHeldReadRow {
  readonly path: string;
  readonly facts: WindowsPathComponentFacts;
  readonly handle: string | null;
  readonly dacl: WindowsDacl | null;
  readonly native: string | null;
  readonly guid: string | null;
  readonly security: string | null;
}

interface MxcHeldReadPath {
  readonly digest: string | null;
  readonly rows: readonly MxcHeldReadRow[];
}

export interface MxcHeldReadEvidence {
  readonly nonce: string;
  readonly creationTime: string;
  readonly installRoot: string;
  readonly imageToken: string;
  readonly paths: readonly MxcHeldReadPath[];
}

const NATIVE_PATH = /^\\Device\\HarddiskVolume\d+\\/iu;
const GUID_PATH = /^\\\\\?\\Volume\{[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\}\\/iu;

function isHandle(value: unknown): value is string {
  return typeof value === "string" && /^[1-9][0-9]{0,19}$/u.test(value) && BigInt(value) < 0xffff_ffff_ffff_ffffn;
}

function requireRow(value: unknown, path: string, seenMissing: boolean): MxcHeldReadRow {
  const row = value as Partial<MxcHeldReadRow> | null;
  if (row === null || typeof row !== "object" || typeof row.path !== "string"
    || windowsPathKey(row.path) !== windowsPathKey(path)
    || !isWindowsPathComponentFacts(row.facts) || row.facts.reparseTag !== 0
    || (row.facts.attributes & 0x400) !== 0 || row.facts.reparseTarget !== null) throw new MxcImagePathUnverifiedError();
  if (row.facts.exists === false) {
    if (row.handle !== null || row.dacl !== null || row.native !== null || row.guid !== null || row.security !== null) throw new MxcImagePathUnverifiedError();
  } else {
    if (seenMissing || row.facts.exists !== true || !isHandle(row.handle) || !isWindowsDacl(row.dacl)
      || windowsObjectKey(row.dacl.identity) !== windowsObjectKey(row.facts)
      || typeof row.native !== "string" || !NATIVE_PATH.test(row.native)
      || typeof row.guid !== "string" || !GUID_PATH.test(row.guid)
      || typeof row.security !== "string" || !/^(?:[a-f0-9]{2}){20,131072}$/u.test(row.security)
      || row.native.replace(NATIVE_PATH, "").toLowerCase() !== path.slice(3).toLowerCase()
      || row.guid.replace(GUID_PATH, "").toLowerCase() !== path.slice(3).toLowerCase()) throw new MxcImagePathUnverifiedError();
  }
  return row as MxcHeldReadRow;
}

export function readMxcHeldReadEvidence(value: unknown, nonce: string, operands: readonly MxcHeldReadOperand[]): MxcHeldReadEvidence {
  const reply = value as Partial<MxcHeldReadEvidence> | null;
  if (reply === null || typeof reply !== "object" || reply.nonce !== nonce || !isHandle(reply.creationTime)
    || typeof reply.installRoot !== "string" || typeof reply.imageToken !== "string"
    || !Array.isArray(reply.paths) || reply.paths.length !== operands.length) throw new MxcImagePathUnverifiedError();
  const image = operands[1].path;
  if (windowsPathKey(win32.dirname(operands[0].path)) !== windowsPathKey(reply.installRoot)) throw new MxcImagePathUnverifiedError();
  parseMxcInstallImagePath(`"${image}"`, reply.installRoot, image.slice(0, 3));
  const paths = reply.paths.map((entry, index) => {
    const operand = operands[index];
    const chain = [operand.path];
    for (let path = operand.path; path !== win32.dirname(path); path = win32.dirname(path)) chain.unshift(win32.dirname(path));
    if (entry === null || typeof entry !== "object" || !Array.isArray(entry.rows) || entry.rows.length !== chain.length
      || (operand.content ? typeof entry.digest !== "string" || !/^[0-9a-f]{64}$/u.test(entry.digest) : entry.digest !== null)) {
      throw new MxcImagePathUnverifiedError();
    }
    let missing = false;
    const rows = entry.rows.map((candidate: unknown, rowIndex: number) => {
      const row = requireRow(candidate, chain[rowIndex], missing);
      missing = row.facts.exists === false;
      if ((rowIndex === 0 && missing) || (rowIndex < chain.length - 1 && row.facts.exists && !row.facts.directory)) {
        throw new MxcImagePathUnverifiedError();
      }
      return row;
    });
    if (operand.content && (missing || rows.at(-1)?.facts.directory)) throw new MxcImagePathUnverifiedError();
    return { digest: entry.digest as string | null, rows };
  });
  if (reply.imageToken !== `\\\\.\\GLOBALROOT${paths[1].rows.at(-1)?.native}`
    || paths[0].rows.at(-1)?.facts.exists !== true || paths[0].rows.at(-1)?.facts.directory
    || paths[2].rows.at(-1)?.facts.exists !== true || !paths[2].rows.at(-1)?.facts.directory) throw new MxcImagePathUnverifiedError();
  for (const { rows } of paths.slice(0, 2)) {
    for (const row of rows.slice(1)) {
      if (mxcReleaseGateWritableByOthers(row.dacl, row.facts.directory)) throw new MxcInstallAclWeakError();
    }
  }
  return { nonce, creationTime: reply.creationTime, installRoot: reply.installRoot, imageToken: reply.imageToken, paths };
}

/** Check the native observations against ranked identity and prove the path's namespace against untrusted writers. */
export function assertMxcRankedHeldReadPath(path: MxcHeldReadPath, admitted: Pick<AdmittedObligation,
  "target" | "anchorTarget" | "chain" | "kind" | "identity">): void {
  const present = path.rows.filter(row => row.facts.exists);
  const anchor = present.at(-1);
  const leaf = path.rows.at(-1);
  if (leaf === undefined || anchor === undefined || windowsPathKey(leaf.path) !== windowsPathKey(admitted.target)
    || windowsPathKey(anchor.path) !== windowsPathKey(admitted.anchorTarget)
    || present.length !== admitted.chain.length || present.some((row, index) => windowsObjectKey(row.facts) !== windowsObjectKey(admitted.chain[index]))
    || (admitted.kind === "missing" ? leaf.facts.exists !== false : leaf.facts.exists !== true
      || admitted.identity === null || windowsObjectKey(leaf.facts) !== windowsObjectKey(admitted.identity)
      || leaf.facts.directory !== (admitted.kind === "dir"))) {
    throw new MxcProcessContractError("Held Windows path differs from ranked admission");
  }
  assertMxcHeldReadNamespace(path);
}

export function assertMxcHeldReadNamespace(path: MxcHeldReadPath): void {
  const present = path.rows.filter(row => row.facts.exists);
  const vacantUnderRoot = present.length === 1 && path.rows.length > present.length;
  const relevant = vacantUnderRoot ? present : present.slice(1);
  if (relevant.some(row => mxcReleaseGateWritableByOthers(row.dacl, row.facts.directory))) {
    throw new MxcProcessContractError("Held Windows path namespace cannot be verified");
  }
}
