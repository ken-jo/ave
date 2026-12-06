import { hostname } from "node:os";

export type Spelling = (plain: string) => string;
export const share = (host: string): Spelling => plain => `\\\\${host}\\${plain[0]}$\\${plain.slice(3)}`;
export const FORWARD_CASE: Spelling = plain => `//LocalHost/${plain.slice(0, 1).toLowerCase()}$/${plain.slice(3).replaceAll("\\", "/")}`;
export const GLOBALROOT: Spelling = plain => `\\\\?\\GLOBALROOT\\??\\${plain}`;
export const ALIASES: ReadonlyArray<[string, Spelling]> = [
  ["\\\\.\\X:", plain => `\\\\.\\${plain}`],
  ["\\\\localhost\\X$", share("localhost")],
  ["\\\\127.0.0.1\\X$", share("127.0.0.1")],
  ["\\\\?\\UNC\\localhost\\X$", share("?\\UNC\\localhost")],
  ["\\\\.\\UNC\\localhost\\X$", share(".\\UNC\\localhost")],
  ["//LocalHost/x$ (case, slashes)", FORWARD_CASE],
  ["\\\\<own host name>\\X$", plain => share(hostname())(plain)],
];
export const UNPROVEN: ReadonlyArray<[string, Spelling]> = [
  ["\\\\?\\GLOBALROOT\\??\\X:", GLOBALROOT],
  ["\\\\?\\Volume{GUID}", plain => `\\\\?\\Volume{00000000-0000-0000-0000-000000000000}\\${plain.slice(3)}`],
  ["\\\\.\\X: with a trailing dot", plain => `\\\\.\\${plain}.`],
];
