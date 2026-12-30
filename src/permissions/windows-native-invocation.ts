import type { ShellCommandEvent } from "../shared/shell-execution.js";
import { win32 } from "node:path";
import { WINDOWS_VERIFIED_BASH_INSTALLATIONS } from "../shared/host-git-executable.js";
import { queryWindowsSystemDirectorySync } from "../main/windows-paths/path-kind-launcher.js";
import { isWindowsNativeCommand, windowsNativeOperandRoles } from "../shared/windows-native-command-operands.js";
import { proveLocalShellExecutable, sameShellExecutable, type ShellExecutableIdentity } from "./rules/windows-shell-executable.js";
import { holdVerifiedWindowsImage } from "./mxc-supervisor-image-hold.js";

declare const windowsNativeInvocationBrand: unique symbol;
export interface WindowsNativeInvocation { readonly [windowsNativeInvocationBrand]: true }
interface NativeInvocation {
  readonly command: string;
  readonly dialect: "bash" | "powershell";
  readonly cwd: string;
  readonly argv: readonly string[];
  readonly image: ShellExecutableIdentity;
  readonly directoryListing: boolean;
  readonly nonPathIndices: readonly number[];
  readonly writeRoots: readonly string[];
}
const issued = new WeakMap<WindowsNativeInvocation, NativeInvocation>();

export function prepareWindowsNativeInvocation(
  command: string, cwd: string, dialect: NativeInvocation["dialect"], writeRoots: readonly string[],
): WindowsNativeInvocation | undefined {
  if (process.platform !== "win32" || process.arch === "ia32") return undefined;
  // Only a single unquoted, unexpanded command in the native drive namespace.
  if (!/^[ \t]*[A-Za-z]:[\\/](?:[A-Za-z0-9_-]+[\\/])+[A-Za-z]+\.exe(?:[ \t]+\/?[A-Za-z]+)+[ \t]*$(?![\s\S])/i.test(command)) return undefined;
  const argv = command.trim().split(/[ \t]+/u);
  const [target] = argv;
  if (target === undefined) return undefined;
  if (dialect === "bash" && target.includes("\\")) return undefined;
  const name = win32.basename(target).toLowerCase();
  if (!isWindowsNativeCommand(name)) return undefined;
  const roles = windowsNativeOperandRoles(name, argv.slice(1));
  if (!roles) return undefined;
  try {
    const expected = win32.join(queryWindowsSystemDirectorySync(), name);
    if (win32.relative(expected, target) !== "") return undefined;
    const image = proveLocalShellExecutable(expected, writeRoots);
    if (!image) return undefined;
    const handle = Object.freeze({}) as WindowsNativeInvocation;
    issued.set(handle, Object.freeze({
      command, dialect, cwd, image, argv: Object.freeze(argv),
      directoryListing: roles.includes("builtin"),
      nonPathIndices: Object.freeze(roles.map((_, index) => index + 1)),
      writeRoots: Object.freeze([...writeRoots]),
    }));
    return handle;
  } catch { return undefined; }
}

export function windowsNativeInvocationFor(
  handle: WindowsNativeInvocation | undefined, command: string | undefined, cwd: string, dialect: NativeInvocation["dialect"],
): NativeInvocation | undefined {
  const proof = handle === undefined ? undefined : issued.get(handle);
  return proof?.command === command && proof?.dialect === dialect && win32.relative(proof.cwd, cwd) === "" ? proof : undefined;
}

export function matchesWindowsNativeBashEvent(proof: NativeInvocation | undefined, event: ShellCommandEvent): proof is NativeInvocation {
  return proof !== undefined && event.argv.length === proof.argv.length
    && proof.argv.every((word, index) => word === event.argv[index] && word === event.original.words[index]?.source.raw);
}

/** The installation launcher can forward to another process. Pin the shell image that consumes the script. */
export function proveWindowsNativeBashInterpreter(selected: string, writeRoots: readonly string[]): ShellExecutableIdentity | undefined {
  if (process.platform !== "win32" || process.arch === "ia32") return undefined;
  const installation = WINDOWS_VERIFIED_BASH_INSTALLATIONS.find(({ executable }) =>
    win32.relative(selected, executable) === "" ||
    win32.relative(selected, win32.resolve(win32.dirname(executable), "..", "..", "bin", "bash.exe")) === "");
  if (!installation) return undefined;
  try {
    return proveLocalShellExecutable(installation.executable, writeRoots, { require64Bit: true });
  } catch { return undefined; }
}

export function assertWindowsNativeInvocationCurrent(
  handle: WindowsNativeInvocation, command: string, cwd: string, dialect: NativeInvocation["dialect"],
): void {
  const proof = windowsNativeInvocationFor(handle, command, cwd, dialect);
  if (proof) {
    const expected = win32.join(queryWindowsSystemDirectorySync(), win32.basename(proof.image.path));
    if (win32.relative(expected, proof.image.path) === ""
      && sameShellExecutable(proveLocalShellExecutable(expected, proof.writeRoots), proof.image)) return;
  }
  throw new Error("The selected Windows native invocation changed before launch");
}

export function holdWindowsNativeInvocation(
  handle: WindowsNativeInvocation | undefined, command: string, cwd: string, dialect: NativeInvocation["dialect"],
  interpreter: ShellExecutableIdentity | undefined,
): (() => void) | undefined {
  if (handle === undefined) return undefined;
  let releaseInterpreter: (() => void) | undefined;
  try {
    const proof = windowsNativeInvocationFor(handle, command, cwd, dialect);
    if (proof === undefined || interpreter === undefined) throw new Error("Missing image evidence");
    releaseInterpreter = holdVerifiedWindowsImage(interpreter.path, interpreter.identity, interpreter.sha256);
    const releaseTarget = holdVerifiedWindowsImage(proof.image.path, proof.image.identity, proof.image.sha256);
    const release = releaseInterpreter;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      try { releaseTarget(); } finally { release(); }
    };
  } catch {
    releaseInterpreter?.();
    throw new Error("The selected Windows native invocation changed before launch");
  }
}
