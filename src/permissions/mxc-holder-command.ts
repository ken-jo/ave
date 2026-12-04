import { win32 as winPath } from "node:path";
import { WINDOWS_COMMAND_LINE_LIMIT, windowsCommandLine } from "../shared/windows-command-line.js";
import { MxcProcessContractError } from "./mxc-extension-errors.js";

const HOLDER_MODE = "--mxc-holder";
const IMAGE_TOKEN = /^(?:"([^"]+)"|([^" \t]+))(?=[ \t]|$)/u;

export function mxcImageToken(line: string): { image: string; end: number } | undefined {
  const match = IMAGE_TOKEN.exec(line);
  const image = match?.[1] ?? match?.[2];
  if (!match || !image || !/^[a-z]:\\.*\.(?:exe|com)$/iu.test(image) ||
    image.slice(3).split("\\").some(part => !part || /[<>:"/|?*]|[. ]$/u.test(part)
      || Array.from(part).some(character => character.charCodeAt(0) < 32))) return;
  return { image, end: match[0].length };
}

export function mxcHolderCommand(bootstrap: string, originalLine: string): string {
  const outer = `${windowsCommandLine(bootstrap, [HOLDER_MODE])} ${originalLine}`;
  if (outer.length + 1 > WINDOWS_COMMAND_LINE_LIMIT || originalLine.length + 1 > WINDOWS_COMMAND_LINE_LIMIT) {
    throw new MxcProcessContractError("Container command line exceeds the process limit");
  }
  return outer;
}

export function parseMxcHolderCommand(line: string): {
  bootstrap: string; originalImage: string; originalLine: string;
} | undefined {
  if (/[\0\r\n]/u.test(line) || line.length + 1 > WINDOWS_COMMAND_LINE_LIMIT) return;
  const outer = mxcImageToken(line);
  if (!outer || !/\\windows-job\\(?:x64|arm64)\\ave-job\.exe$/iu.test(outer.image)) return;
  const prefix = `${windowsCommandLine(outer.image, [HOLDER_MODE])} `;
  if (!line.startsWith(prefix)) return;
  const originalLine = line.slice(prefix.length);
  const original = mxcImageToken(originalLine);
  if (!original?.image.toLowerCase().endsWith(".exe")
    || originalLine.slice(0, original.end) !== windowsCommandLine(original.image, [])
    || (originalLine[original.end] !== undefined && originalLine[original.end] !== " ")
    || winPath.relative(outer.image, original.image) === "") return;
  return { bootstrap: outer.image, originalImage: original.image, originalLine };
}
