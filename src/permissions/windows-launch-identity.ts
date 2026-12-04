import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { win32 } from "node:path";
import { canonicalStringify } from "../shared/canonical-json.js";
import { admitWindowsLookupPaths } from "./admitted-obligation.js";
import { MxcProcessContractError } from "./mxc-extension-errors.js";
import { stripExtendedPathPrefix } from "./sandbox-path-spelling.js";
import type { ExactLaunchDefinition, WindowsLaunchPathIdentity } from "./windows-extension-trust.js";

function refusal(): MxcProcessContractError {
  return new MxcProcessContractError("Trusted Windows extension start was refused");
}

export function captureWindowsLaunchPath(path: string, kind: "file" | "dir"): WindowsLaunchPathIdentity {
  if (process.platform !== "win32" || !win32.isAbsolute(path)) throw refusal();
  const entry = admitWindowsLookupPaths([path], "mxc-launch").get(path);
  if (entry?.kind !== kind || entry.identity === null) throw refusal();
  const target = win32.normalize(stripExtendedPathPrefix(entry.target));
  if (!/^[A-Za-z]:\\/u.test(target)) throw refusal();
  return { path: target === win32.parse(target).root ? target : target.replace(/\\+$/u, ""), ...entry.identity };
}

export function captureWindowsLaunchFile(path: string, requirePhysicalSpelling = false): ExactLaunchDefinition["image"] {
  const identity = captureWindowsLaunchPath(path, "file");
  if (requirePhysicalSpelling && win32.normalize(stripExtendedPathPrefix(path)).toUpperCase() !== identity.path.toUpperCase()) throw refusal();
  const digest = createHash("sha256").update(readFileSync(identity.path)).digest("hex");
  if (canonicalStringify(captureWindowsLaunchPath(path, "file")) !== canonicalStringify(identity)) throw refusal();
  return { ...identity, digest };
}
