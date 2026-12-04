import { posix } from "node:path";

export function containsReadControlCharacter(value: string): boolean {
  return [...value].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
}

export interface VerifiedReadTarget {
  readonly path: string;
  readonly access: "content" | "metadata";
  readonly depth?: number;
  readonly acceptFile?: boolean;
  readonly allowMissing?: boolean;
  readonly followLeaf?: boolean;
  readonly searchIgnores?: true;
  readonly skipDotEntries?: true;
}

export interface LocalReadRecipe {
  readonly args: readonly string[];
  readonly targets: readonly VerifiedReadTarget[];
}

const MAC_UTILITIES = Object.freeze({
  ls: "/bin/ls", cat: "/bin/cat", pwd: "/bin/pwd", echo: "/bin/echo",
  head: "/usr/bin/head", tail: "/usr/bin/tail", wc: "/usr/bin/wc",
  grep: "/usr/bin/grep", rg: "/usr/bin/rg", find: "/usr/bin/find",
});
type UtilityName = keyof typeof MAC_UTILITIES;

function isUtilityName(name: string): name is UtilityName {
  return Object.hasOwn(MAC_UTILITIES, name);
}

export function localUtilityCandidates(name: string, platform: NodeJS.Platform): readonly string[] {
  if (!isUtilityName(name) || (platform !== "linux" && platform !== "darwin")) return [];
  const system = platform === "darwin" ? MAC_UTILITIES[name] : `/usr/bin/${name}`;
  return name === "rg" ? [system, "/opt/rg/bin/rg"] : [system];
}

function checkFlags(args: readonly string[], flags: string, count?: { min: number }): { options: string[]; operands: string[] } | undefined {
  const options: string[] = [];
  let index = 0;
  while (index < args.length) {
    const arg = args[index];
    if (arg === undefined) return undefined;
    if (arg === "--") { index += 1; break; }
    if (count && (arg === "-n" || arg === "-c")) {
      if (options.length !== 0) return undefined;
      const value = args[++index];
      if (value === undefined || !boundedCount(value, count.min)) return undefined;
      options.push(arg, value);
    } else if (arg.startsWith("-") && arg.length > 1) {
      if (![...arg.slice(1)].every(flag => flags.includes(flag))) return undefined;
      options.push(arg);
    } else break;
    index += 1;
  }
  const operands = args.slice(index);
  return operands.every(path => path.length > 0 && path !== "-") ? { options, operands } : undefined;
}

function boundedCount(value: string | undefined, min: number, max = 1_000_000): boolean {
  return value !== undefined && /^(?:0|[1-9][0-9]{0,6})$/.test(value) && Number(value) >= min && Number(value) <= max;
}

function files(args: readonly string[], flags: string, count?: { min: number }): LocalReadRecipe | undefined {
  const parsed = checkFlags(args, flags, count);
  if (!parsed?.operands.length) return undefined;
  return { args: [...parsed.options, "--", ...parsed.operands],
    targets: parsed.operands.map(path => ({ path, access: "content" })) };
}

function search(args: readonly string[], rg: boolean): LocalReadRecipe | undefined {
  const flags = rg ? "Finvclq" : "FEinvclq";
  const options: string[] = [];
  let pattern: string | undefined;
  let index = 0;
  for (; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) return undefined;
    if (arg === "--") { index += 1; break; }
    if (arg === "-e") {
      if (pattern !== undefined || args[index + 1] === undefined) return undefined;
      pattern = args[++index];
    } else if (arg.startsWith("-") && arg.length > 1) {
      if (![...arg.slice(1)].every(flag => flags.includes(flag))) return undefined;
      options.push(arg);
    } else break;
  }
  pattern ??= args[index++];
  const operands = args.slice(index);
  if (pattern === undefined || operands.length === 0 || operands.some(path => path === "-" || path.length === 0)) return undefined;
  const modes = options.join("").replaceAll("-", "");
  if (modes.includes("F") && modes.includes("E") || [..."clq"].filter(flag => modes.includes(flag)).length > 1) return undefined;
  return {
    args: [...(rg ? ["--no-config", "--no-ignore-global"] : []), ...options, "-e", pattern, "--", ...operands],
    targets: operands.map(path => ({ path, access: "content", ...(rg ? { depth: Infinity, acceptFile: true, searchIgnores: true } : {}) })),
  };
}

function find(args: readonly string[]): LocalReadRecipe | undefined {
  const roots: string[] = [];
  let index = 0;
  for (; index < args.length; index += 1) {
    const value = args[index];
    if (value === undefined) return undefined;
    if (value.startsWith("-") || /^[(!)]$/u.test(value)) break;
    if (!value) return undefined;
    roots.push(value);
  }
  if (roots.length === 0) roots.push(".");
  let depth: number | undefined;
  let xdev = false;
  let print: string | undefined;
  const tests: string[] = [];
  while (index < args.length) {
    const flag = args[index++];
    const operand = args[index];
    if (flag === undefined) return undefined;
    if (flag === "-xdev" && !xdev) {
      xdev = true;
    } else if (flag === "-maxdepth" && depth === undefined && boundedCount(args[index], 0, 32)) {
      depth = Number(args[index++]);
    } else if ((flag === "-name" || flag === "-iname") && operand !== undefined && !operand.includes("/")) {
      tests.push(flag, operand);
      index += 1;
    } else if (flag === "-type" && operand !== undefined && /^[fdl]$/.test(operand)) {
      tests.push(flag, operand);
      index += 1;
    } else if ((flag === "-print" || flag === "-print0") && index === args.length) {
      print = flag;
    } else return undefined;
  }
  return {
    args: ["-P", ...roots, ...(xdev ? ["-xdev"] : []), ...(depth === undefined ? [] : ["-maxdepth", String(depth)]), ...tests, print ?? "-print"],
    targets: roots.map(path => ({ path, access: "metadata", depth: depth ?? Infinity, acceptFile: true, followLeaf: false })),
  };
}

export function localReadArguments(argv: readonly string[]): LocalReadRecipe | undefined {
  const [head = "", ...args] = argv;
  if (argv.some(containsReadControlCharacter)) return undefined;
  switch (posix.basename(head)) {
    case "echo":
      return args[0]?.startsWith("-") || args.some(arg => arg.includes("\\")) ? undefined : { args, targets: [] };
    case "pwd":
      return args.length === 0 || args.length === 1 && args[0] === "-P" ? { args: ["-P"], targets: [] } : undefined;
    case "ls": {
      const parsed = checkFlags(args, "aAl1dhtr");
      if (!parsed) return undefined;
      const paths = parsed.operands.length === 0 ? ["."] : parsed.operands;
      const depth = parsed.options.some(option => option.includes("d")) ? 0 : 1;
      const skipDotEntries = !parsed.options.some(option => /[aA]/u.test(option));
      // The native listing otherwise enables hidden entries by default for root on macOS.
      const visibility = skipDotEntries && process.platform === "darwin" ? ["-I"] : [];
      return { args: [...visibility, ...parsed.options, "--", ...parsed.operands],
        targets: paths.map(path => ({ path, access: "metadata", depth, acceptFile: true, ...(skipDotEntries && { skipDotEntries: true }) })) };
    }
    case "cat": return files(args, "nb");
    case "head": return files(args, "", { min: 1 });
    case "tail": return files(args, "", { min: 0 });
    case "wc": return files(args, "lwcm");
    case "grep": return search(args, false);
    case "rg": return search(args, true);
    case "find": return find(args);
    default: return undefined;
  }
}

const POWERSHELL_MODULES = Object.freeze({
  "Get-ChildItem": "Microsoft.PowerShell.Management",
  "Get-Content": "Microsoft.PowerShell.Management",
  "Get-Location": "Microsoft.PowerShell.Management",
  "Test-Path": "Microsoft.PowerShell.Management",
  "Select-String": "Microsoft.PowerShell.Utility",
});

export function powerShellReadName(head: string): keyof typeof POWERSHELL_MODULES | undefined {
  const name = head.split("\\").at(-1);
  const canonical = Object.keys(POWERSHELL_MODULES).find(key => key.toLowerCase() === name?.toLowerCase()) as keyof typeof POWERSHELL_MODULES | undefined;
  if (!canonical) return undefined;
  return head.toLowerCase() === canonical.toLowerCase() ||
    head.toLowerCase() === `${POWERSHELL_MODULES[canonical]}\\${canonical}`.toLowerCase() ? canonical : undefined;
}

export function powerShellReadArguments(argv: readonly string[]): LocalReadRecipe | undefined {
  const [head = "", ...args] = argv;
  const name = powerShellReadName(head);
  if (!name || argv.some(containsReadControlCharacter)) return undefined;
  const parameters = new Map<string, string | true>();
  const takesValue = new Set(["-literalpath", "-pattern", "-pathtype", "-totalcount", "-tail"]);
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index]?.toLowerCase();
    if (key === undefined) return undefined;
    if (parameters.has(key)) return undefined;
    if (takesValue.has(key)) {
      const value = args[++index];
      if (value === undefined) return undefined;
      parameters.set(key, value);
    } else parameters.set(key, true);
  }
  const only = (...keys: string[]) => [...parameters.keys()].every(key => keys.includes(key));
  const path = parameters.get("-literalpath");
  if (typeof path === "string" && (!path || /[:\\]/.test(path))) return undefined;
  const output: string[] = [`${POWERSHELL_MODULES[name]}\\${name}`];
  if (typeof path === "string") output.push("-LiteralPath", path);
  switch (name) {
    case "Get-Location":
      return only() ? { args: output, targets: [] } : undefined;
    case "Get-ChildItem":
      if (!only("-literalpath", "-name")) return undefined;
      if (parameters.has("-name")) output.push("-Name");
      return { args: output, targets: [{ path: typeof path === "string" ? path : ".", access: "metadata", depth: 1, acceptFile: true }] };
    case "Test-Path": {
      if (typeof path !== "string" || !only("-literalpath", "-pathtype")) return undefined;
      const type = parameters.get("-pathtype");
      if (type !== undefined) {
        if (typeof type !== "string" || !/^(?:any|leaf|container)$/i.test(type)) return undefined;
        output.push("-PathType", type);
      }
      return { args: output, targets: [{ path, access: "metadata", acceptFile: true, allowMissing: true }] };
    }
    case "Get-Content": {
      if (typeof path !== "string" || !only("-literalpath", "-raw", "-totalcount", "-tail") || parameters.size > 2) return undefined;
      if (parameters.has("-raw")) output.push("-Raw");
      for (const [key, option] of [["-totalcount", "-TotalCount"], ["-tail", "-Tail"]] as const) {
        const count = parameters.get(key);
        if (count === undefined) continue;
        if (typeof count !== "string" || !boundedCount(count, 0)) return undefined;
        output.push(option, count);
      }
      return { args: output, targets: [{ path, access: "content" }] };
    }
    case "Select-String": {
      const pattern = parameters.get("-pattern");
      if (typeof path !== "string" || typeof pattern !== "string" ||
          !only("-literalpath", "-pattern", "-simplematch", "-casesensitive", "-quiet", "-list") ||
          parameters.has("-quiet") && parameters.has("-list")) return undefined;
      output.push("-Pattern", pattern);
      for (const option of ["-SimpleMatch", "-CaseSensitive", "-Quiet", "-List"]) {
        if (parameters.has(option.toLowerCase())) output.push(option);
      }
      return { args: output, targets: [{ path, access: "content" }] };
    }
  }
}
