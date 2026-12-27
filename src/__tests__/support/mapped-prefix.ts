import { execFile, type ChildProcess, type ExecException, type ExecFileOptions } from "node:child_process";
import { promises as fs, type StatOptions } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";

/**
 * Serves an absolute install prefix, its parents included, from a fixture folder, so layouts below fixed system paths can be tested without touching
 * them. Needs a mocked `execFile` and `lstat`, as `maskFixtureAncestorAcl` leaves them; `vi.restoreAllMocks` ends it.
 */
export function mapPrefixIntoFixture(fixtureRoot: string, prefix: string): { readonly translate: (path: string) => string } {
  const translate = (path: string): string => {
    const mapped = path !== "/" && (path === prefix || path.startsWith(`${prefix}/`) || prefix.startsWith(`${path}/`));
    return mapped ? join(fixtureRoot, path.slice(1)) : path;
  };
  const project = (path: string): string => path.replaceAll(fixtureRoot, "");
  // The ancestor mask already replaces `lstat`; a second spy on it would call itself.
  const masked = vi.isMockFunction(fs.lstat) ? vi.mocked(fs.lstat).getMockImplementation() : undefined;
  const lstat = (masked ?? fs.lstat.bind(fs)) as (path: string, ...args: unknown[]) => Promise<unknown>;
  const stat = fs.stat.bind(fs);
  const access = fs.access.bind(fs);
  const open = fs.open.bind(fs);
  const readFile = fs.readFile.bind(fs);
  const realpath = fs.realpath.bind(fs);
  const readlink = fs.readlink.bind(fs);
  type LsExecutor = (command: string, args: string[], options: ExecFileOptions,
    callback: (error: ExecException | null, stdout: string, stderr: string) => void) => ChildProcess;
  const runFile = vi.mocked(execFile).getMockImplementation() as unknown as LsExecutor;
  vi.spyOn(fs, "lstat").mockImplementation(((path: string, ...args: unknown[]) => lstat(translate(String(path)), ...args)) as typeof fs.lstat);
  vi.spyOn(fs, "stat").mockImplementation((async (path: string, options?: StatOptions) => stat(translate(String(path)), options)) as typeof fs.stat);
  vi.spyOn(fs, "access").mockImplementation((path, mode) => access(translate(String(path)), mode));
  vi.spyOn(fs, "open").mockImplementation(((path, ...args) => open(translate(String(path)), ...args)) as typeof fs.open);
  vi.spyOn(fs, "readFile").mockImplementation((async (path: string, options: BufferEncoding | null = null) => readFile(translate(String(path)), options)) as typeof fs.readFile);
  vi.spyOn(fs, "readlink").mockImplementation(((path) => readlink(translate(String(path)))) as typeof fs.readlink);
  vi.spyOn(fs, "realpath").mockImplementation((async (path) => project(await realpath(translate(String(path))))) as typeof fs.realpath);
  const projectLs: LsExecutor = (command, args, options, callback) => runFile(command,
    args.map(translate), options, (error, stdout, stderr) => callback(error, project(stdout), stderr));
  vi.mocked(execFile).mockImplementation(projectLs as unknown as typeof execFile);
  return { translate };
}
