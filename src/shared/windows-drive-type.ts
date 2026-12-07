import { createRequire } from "node:module";
import type * as Ffi from "koffi";

/** `GetDriveTypeW` answer for a fixed disk; removable, remote, optical, RAM and unknown drives have other values. */
export const WINDOWS_DRIVE_FIXED = 3;

type DriveTypeQuery = (root: string) => number;

let bound: DriveTypeQuery | undefined;
let override: DriveTypeQuery | undefined;

function bindDriveType(): DriveTypeQuery {
  const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
  const ffi: typeof Ffi = requireNative("koffi");
  const driveType = ffi.load("kernel32.dll").func("uint32_t __stdcall GetDriveTypeW(str16)");
  return (root: string) => Number(driveType(root));
}

/** The OS drive type of a drive root (`X:\`). Any failure to ask is an unknown drive (0). */
export function windowsDriveType(root: string): number {
  if (!/^[A-Za-z]:\\$/u.test(root)) return 0;
  try {
    if (override !== undefined) return override(root);
    bound ??= bindDriveType();
    return bound(root);
  } catch {
    return 0;
  }
}

/** Replaces the drive type query; without an argument the OS answers again. */
export function setWindowsDriveTypeForTest(next?: DriveTypeQuery): void {
  override = next;
}
