import { win32 as winPath } from "node:path";
import { MxcImagePathUnverifiedError } from "./mxc-extension-errors.js";

function installDescendant(root: string, path: string): string {
  const relative = winPath.relative(root, path);
  if (!/^[a-z]:\\/iu.test(root) || !relative || relative === ".." || relative.startsWith("..\\") || winPath.isAbsolute(relative)) {
    throw new MxcImagePathUnverifiedError();
  }
  return relative;
}

/** The host executable fixes the installation within the machine's Program Files directory. */
export function mxcMachineInstallPath(programFiles: string, hostExecutable: string): string {
  return winPath.join(programFiles, installDescendant(programFiles, winPath.dirname(hostExecutable)));
}

/** Check the command token's spelling and scope before opening the image or any ancestors. */
export function parseMxcInstallImagePath(command: string, installRoot: string, bootDrive: string): {
  root: string; components: string[]; argumentsSuffix: string;
} {
  const match = /^(?:"([^"]+)"|([^" \t]+))(?=[ \t]|$)/u.exec(command);
  const image = match?.[1] ?? match?.[2];
  if (!match || !image || !/^[a-z]:\\/iu.test(image) || !/\.(?:exe|com)$/iu.test(image)) {
    throw new MxcImagePathUnverifiedError();
  }
  installDescendant(installRoot, image);
  const root = image.slice(0, 3);
  if (root.toLowerCase() !== bootDrive.toLowerCase() || root.toLowerCase() !== installRoot.slice(0, 3).toLowerCase()) {
    throw new MxcImagePathUnverifiedError();
  }
  const components = image.slice(root.length).split("\\");
  if (components.some(part => !part || /[<>:"/|?*]/u.test(part) || /[. ]$/u.test(part) || [...part].some(character => character < " "))) {
    throw new MxcImagePathUnverifiedError();
  }
  return { root, components, argumentsSuffix: command.slice(match[0].length) };
}
