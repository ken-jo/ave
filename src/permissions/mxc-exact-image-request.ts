import { win32 } from "node:path";
import { windowsCommandLine } from "../shared/windows-command-line.js";
import { MxcProcessContractError } from "./mxc-extension-errors.js";
import type { MxcHeldReadEvidence } from "./mxc-held-read-evidence.js";

const CREATE = Buffer.from("AVC1");
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_WIDE_UNITS = 32767;

export interface MxcExactImageRequest {
  readonly sourcePid: number;
  readonly held: MxcHeldReadEvidence;
  readonly image: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
}

function invalid(): never {
  throw new MxcProcessContractError("Exact managed launch request is invalid");
}

function number(value: number): Buffer {
  const result = Buffer.alloc(4);
  result.writeUInt32LE(value);
  return result;
}

function handle(value: string): Buffer {
  const result = Buffer.alloc(8);
  result.writeBigUInt64LE(BigInt(value));
  return result;
}

function wide(value: string, environment = false): Buffer[] {
  if (!value.length || value.length > MAX_WIDE_UNITS || (!environment && value.includes("\0"))) invalid();
  return [number(value.length), Buffer.from(value, "utf16le")];
}

function sealedEnvironment(environment: MxcExactImageRequest["environment"]): string {
  const names = new Set<string>();
  const entries = Object.entries(environment).sort(([left], [right]) => {
    const a = left.toUpperCase();
    const b = right.toUpperCase();
    return a < b ? -1 : a > b ? 1 : 0;
  }).map(([name, value]) => {
    const key = name.toUpperCase();
    if (!name || /[=\0]/u.test(name) || value.includes("\0") || names.has(key)) invalid();
    names.add(key);
    return [name, "=", value].join("");
  });
  return `${entries.join("\0")}\0\0`;
}

/** Convert live helper-source handles into the launcher's bounded private create record. */
export function encodeMxcExactImageRequest(input: MxcExactImageRequest): Buffer {
  const paths = input.held.paths;
  // Each source handle has exactly one row even when two distinct held handles name the same object.
  const locations = paths.map(path => path.rows.at(-1)?.path);
  if (locations[1] !== input.image || locations[2] !== input.cwd) invalid();
  const indexes = new Map<string, number>();
  const objects: Buffer[] = [];
  let bytes = 0;
  for (const { rows } of paths) {
    for (const row of rows) {
      if (row.handle === null) continue;
      if (indexes.has(row.handle) || row.facts.volumeSerial === null || row.facts.fileId === null ||
        row.native === null || row.guid === null || row.security === null) invalid();
      indexes.set(row.handle, indexes.size);
      const security = Buffer.from(row.security, "hex");
      const object = Buffer.concat([
        handle(row.handle), handle(row.facts.volumeSerial), Buffer.from(row.facts.fileId.slice(2), "hex").reverse(),
        number(row.facts.attributes), number(row.facts.reparseTag),
        ...wide(row.native), ...wide(row.guid), number(security.length), security,
      ]);
      bytes += object.length;
      if (bytes > MAX_FRAME_BYTES) invalid();
      objects.push(object);
    }
  }
  const indexOf = (value: string | null | undefined): number => {
    const index = value == null ? undefined : indexes.get(value);
    return index === undefined ? invalid() : index;
  };
  const location = (path: typeof paths[number]): Buffer[] => {
    const { rows } = path;
    return [number(indexOf(rows.at(-1)?.handle)), number(indexOf(rows.at(-2)?.handle)), ...wide(win32.basename(rows.at(-1)?.path ?? ""))];
  };
  const vacancies = paths.flatMap(({ rows }) => {
    const first = rows.findIndex(row => row.handle === null);
    return first === -1 ? [] : [[number(indexOf(rows[first - 1]?.handle)), ...wide(win32.basename(rows[first].path))]];
  });
  const frame = Buffer.concat([
    number(input.sourcePid), handle(input.held.creationTime), number(objects.length), ...objects,
    ...location(paths[1]), ...location(paths[2]), number(vacancies.length), ...vacancies.flat(),
    ...wide(windowsCommandLine(input.image, input.args)), ...wide(sealedEnvironment(input.environment), true), ...wide(input.cwd),
  ]);
  if (frame.length > MAX_FRAME_BYTES) invalid();
  return Buffer.concat([CREATE, number(frame.length), frame]);
}
