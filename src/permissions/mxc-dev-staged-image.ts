import { readFileSync, realpathSync } from "node:fs";
import { win32 as winPath } from "node:path";
import type * as Ffi from "koffi";
import { MxcCapabilityUnavailableError, MxcImagePathUnverifiedError } from "./mxc-extension-errors.js";
import type { MxcImageDacl } from "./mxc-supervisor-image-dacl.js";
import { MXC_DEV_HOLDER_HOME_ENV } from "./mxc-holder-host.js";
import { mxcRuntimeWriters, holdMxcSupervisorImage, type MxcHeldSupervisorImage } from "./mxc-supervisor-image-hold.js";

declare const __AVE_WINDOWS_JOB_SHA256__: string | null;

// The release payload check refuses any script carrying this (`assertNoMxcDevHolderPayload`); kept literal in each module.
export const MXC_DEV_STAGED_IMAGE_MARKER = "ave-mxc-dev-holder:v1";

const STAGED_IMAGE = /^[a-f0-9]{32}\\electron\.exe$/u;

/** The development hold mode is for the copy an unpackaged build staged under its Ave home only: the image, resolved through
 * every link, must be exactly `<home>\runtime\mxc-dev-holder\<digest>\electron.exe` with no link on the way. An installed,
 * packaged or relocated image is refused. */
export function assertMxcDevStagedExecutable(executable: string, home: string | undefined): void {
  function refuse(): never {
    throw new MxcCapabilityUnavailableError(`${MXC_DEV_STAGED_IMAGE_MARKER}: only the development copy staged under the Ave home uses the development hold mode`);
  }
  if (home === undefined || !winPath.isAbsolute(home) || !winPath.isAbsolute(executable)) refuse();
  let real: string;
  try { real = realpathSync.native(executable); } catch { refuse(); }
  const lexical = winPath.resolve(executable).toLowerCase();
  const parent = winPath.join(winPath.resolve(home), "runtime", "mxc-dev-holder").toLowerCase();
  if (winPath.resolve(real).toLowerCase() !== lexical || !STAGED_IMAGE.test(winPath.relative(parent, lexical))) refuse();
}

/** A development build's supervisor runs from the copy its main process staged (`mxc-dev-holder.ts`). It holds only that
 * copy's Electron image and job helper, anchored at its own image directory, each read through the held handle against
 * the pin the staged runtime pins and this bundle carry. The staged copy need not be on the boot volume; its fixed volume
 * is still proved. */
export function createMxcDevStagedImageHold(ffi: typeof Ffi, kernel: Ffi.LibraryHandle, advapi: Ffi.LibraryHandle,
  readDacl: (handle: number | bigint) => MxcImageDacl | undefined, resources: string, arch: string,
): (command: string) => MxcHeldSupervisorImage {
  assertMxcDevStagedExecutable(process.execPath, process.env[MXC_DEV_HOLDER_HOME_ENV]);
  const root = winPath.dirname(process.execPath);
  if (winPath.relative(winPath.join(root, "resources"), resources) !== "") {
    throw new MxcCapabilityUnavailableError(`${MXC_DEV_STAGED_IMAGE_MARKER}: supervisor is not running from a staged copy`);
  }
  const jobSha256 = typeof __AVE_WINDOWS_JOB_SHA256__ === "undefined" ? null : __AVE_WINDOWS_JOB_SHA256__;
  // Verified against the staged image before this runs (`verifyMxcSupervisorRuntime`).
  const runtime = JSON.parse(readFileSync(winPath.join(resources, "mxc", arch, "supervisor-runtime-pins.json"), "utf8")) as
    { files: Record<string, string> };
  const imageSha256 = runtime.files[winPath.basename(process.execPath)];
  if (!jobSha256 || !imageSha256) throw new MxcImagePathUnverifiedError();
  const pinned = new Map([
    [process.execPath.toLowerCase(), imageSha256],
    [winPath.join(resources, "windows-job", arch, "ave-job.exe").toLowerCase(), jobSha256],
  ]);
  const trustedWriters = mxcRuntimeWriters(ffi, kernel, advapi);
  return (command) => {
    const match = /^(?:"([^"]+)"|([^" \t]+))(?=[ \t]|$)/u.exec(command);
    const digest = pinned.get((match?.[1] ?? match?.[2] ?? "").toLowerCase());
    if (digest === undefined) throw new MxcImagePathUnverifiedError();
    return holdMxcSupervisorImage(kernel, command, root, readDacl, root.slice(0, 3), undefined, undefined, undefined,
      { imageSha256: digest, trustedWriters });
  };
}
