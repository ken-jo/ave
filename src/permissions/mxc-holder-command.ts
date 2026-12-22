import { win32 as winPath } from "node:path";
import { WINDOWS_COMMAND_LINE_LIMIT, windowsCommandLine } from "../shared/windows-command-line.js";
import { MxcProcessContractError } from "./mxc-extension-errors.js";

const HOLDER_MODE = "--mxc-holder";
const MCP_HOLDER_MODE = "--mxc-mcp-holder";
const PROFILE_HOLDER_MODE = "--mxc-profile-holder";
const IMAGE_ID_OPTION = "--image-id";
const IMAGE_ID_LENGTH = 48;

function isImageIdentity(value: string): boolean {
  return value.length === IMAGE_ID_LENGTH && !/[^0-9a-f]/u.test(value);
}
const IMAGE_TOKEN = /^(?:"([^"]+)"|([^" \t]+))(?=[ \t]|$)/u;

export function mxcImageToken(line: string): { image: string; end: number } | undefined {
  const match = IMAGE_TOKEN.exec(line);
  const image = match?.[1] ?? match?.[2];
  if (!match || !image || !/^[a-z]:\\.*\.(?:exe|com)$/iu.test(image) ||
    image.slice(3).split("\\").some(part => !part || /[<>:"/|?*]|[. ]$/u.test(part)
      || Array.from(part).some(character => character.charCodeAt(0) < 32))) return;
  return { image, end: match[0].length };
}

export function mxcHolderCommand(bootstrap: string, imageIdentity: string, originalLine: string, mode?: "owner-mcp" | "mcp-profile"): string {
  if (!isImageIdentity(imageIdentity)) throw new MxcProcessContractError("Invalid holder image identity");
  const flag = mode === "owner-mcp" ? MCP_HOLDER_MODE : mode === "mcp-profile" ? PROFILE_HOLDER_MODE : HOLDER_MODE;
  const outer = `${windowsCommandLine(bootstrap, [flag, IMAGE_ID_OPTION, imageIdentity])} ${originalLine}`;
  if (outer.length + 1 > WINDOWS_COMMAND_LINE_LIMIT || originalLine.length + 1 > WINDOWS_COMMAND_LINE_LIMIT) {
    throw new MxcProcessContractError("Container command line exceeds the process limit");
  }
  return outer;
}

export function parseMxcHolderCommand(line: string): {
  bootstrap: string; imageIdentity: string; originalImage: string; originalLine: string; ownerApprovedMcp?: true; mcpProfile?: true;
} | undefined {
  if (/[\0\r\n]/u.test(line) || line.length + 1 > WINDOWS_COMMAND_LINE_LIMIT) return;
  const outer = mxcImageToken(line);
  if (!outer || !/\\windows-job\\(?:x64|arm64)\\ave-job\.exe$/iu.test(outer.image)) return;
  const mode = [HOLDER_MODE, MCP_HOLDER_MODE, PROFILE_HOLDER_MODE].find(flag =>
    line.startsWith(`${windowsCommandLine(outer.image, [flag, IMAGE_ID_OPTION])} `));
  if (!mode) return;
  const prefix = `${windowsCommandLine(outer.image, [mode, IMAGE_ID_OPTION])} `;
  const identityEnd = prefix.length + IMAGE_ID_LENGTH;
  const imageIdentity = line.slice(prefix.length, identityEnd);
  if (!isImageIdentity(imageIdentity) || line[identityEnd] !== " ") return;
  const originalLine = line.slice(identityEnd + 1);
  const original = mxcImageToken(originalLine);
  if (!original?.image.toLowerCase().endsWith(".exe")
    || originalLine.slice(0, original.end) !== windowsCommandLine(original.image, [])
    || (originalLine[original.end] !== undefined && originalLine[original.end] !== " ")
    || winPath.relative(outer.image, original.image) === "") return;
  return { bootstrap: outer.image, imageIdentity, originalImage: original.image, originalLine, ...(mode === MCP_HOLDER_MODE ? { ownerApprovedMcp: true, mcpProfile: true }
    : mode === PROFILE_HOLDER_MODE ? { mcpProfile: true } : {}) };
}
