const GRAMMARS = {
  "whoami.exe": [["/groups"], ["/user"], ["/priv"], ["/all"]],
  "ipconfig.exe": [["/all"], ["/displaydns"]],
  "tasklist.exe": [["/v"]],
  "cmd.exe": [["/d", "/c", "dir", "/b"]],
} as const;

export type WindowsNativeCommand = keyof typeof GRAMMARS;
type OperandRole = "switch" | "builtin";

export function isWindowsNativeCommand(name: string): name is WindowsNativeCommand {
  return Object.hasOwn(GRAMMARS, name);
}

/** Classify positions in a literal vector for the image identified by the caller. */
export function windowsNativeOperandRoles(image: WindowsNativeCommand, args: readonly string[]): readonly OperandRole[] | undefined {
  if (!args.every((arg) => /^\/?[A-Za-z]+$/u.test(arg))) return undefined;
  const folded = args.map((arg) => arg.startsWith("/") ? arg.toLowerCase() : arg);
  if (!GRAMMARS[image].some((vector) => vector.length === folded.length && vector.every((word, index) => word === folded[index]))) return undefined;
  return Object.freeze(folded.map((word) => word.startsWith("/") ? "switch" : "builtin"));
}
