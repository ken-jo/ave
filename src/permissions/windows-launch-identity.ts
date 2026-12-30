import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { win32 } from "node:path";
import { canonicalStringify } from "../shared/canonical-json.js";
import { admitWindowsLookupPaths, type AdmittedObligation } from "./admitted-obligation.js";
import { MxcProcessContractError } from "./mxc-extension-errors.js";
import { stripExtendedPathPrefix } from "./sandbox-path-spelling.js";
import type { WindowsExtensionProject } from "./windows-extension-launch.js";
import type { ExactLaunchDefinition, WindowsLaunchPathIdentity } from "./windows-extension-trust.js";

function refusal(): MxcProcessContractError {
  return new MxcProcessContractError("Trusted Windows extension start was refused");
}

function observe(paths: readonly string[]) {
  if (process.platform !== "win32" || paths.some(path => !win32.isAbsolute(path))) throw refusal();
  return admitWindowsLookupPaths(paths, "mxc-launch", "fresh");
}

function identityOf(entry: AdmittedObligation | undefined, kind: "file" | "dir"): WindowsLaunchPathIdentity {
  if (entry?.kind !== kind || entry.identity === null) throw refusal();
  const target = win32.normalize(stripExtendedPathPrefix(entry.target));
  if (!/^[A-Za-z]:\\/u.test(target)) throw refusal();
  return { path: target === win32.parse(target).root ? target : target.replace(/\\+$/u, ""), ...entry.identity };
}

export function captureWindowsLaunchPath(path: string, kind: "file" | "dir"): WindowsLaunchPathIdentity {
  return identityOf(observe([path]).get(path), kind);
}

/** One native batch on either side of the image read. No caller can supply an earlier observation. */
export function captureWindowsLaunchBase(command: string, cwd: string, project?: WindowsExtensionProject) {
  const paths = project === undefined ? [command, cwd] : [command, cwd, project.root];
  const capture = () => {
    const rows = observe(paths);
    return {
      image: identityOf(rows.get(command), "file"),
      cwd: identityOf(rows.get(cwd), "dir"),
      project: project === undefined ? { kind: "user" as const }
        : { kind: "project" as const, id: project.id, root: identityOf(rows.get(project.root), "dir") },
    };
  };
  const before = capture();
  const digest = createHash("sha256").update(readFileSync(before.image.path)).digest("hex");
  if (canonicalStringify(capture()) !== canonicalStringify(before)) throw refusal();
  return { ...before, image: { ...before.image, digest } };
}

export function captureWindowsLaunchFile(path: string, missing: () => Error = refusal): ExactLaunchDefinition["image"] {
  const entry = observe([path]).get(path);
  if (entry?.kind !== "file") throw missing();
  const identity = identityOf(entry, "file");
  if (win32.normalize(stripExtendedPathPrefix(path)).toUpperCase() !== identity.path.toUpperCase()) throw refusal();
  const digest = createHash("sha256").update(readFileSync(identity.path)).digest("hex");
  if (canonicalStringify(captureWindowsLaunchPath(path, "file")) !== canonicalStringify(identity)) throw refusal();
  return { ...identity, digest };
}
