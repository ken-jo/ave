// One way for every subscription CLI the person installed: find it, check it in full once, remember the check by the file's values, start it where it
// is, and check again when the file changes. A runtime brings only what its program needs: where to look, which file to start, and the checks.
import { constants as fsConstants, promises as fs } from "node:fs";
import { isAbsolute, win32 } from "node:path";
import { fullyQualifiedCliPath, isPlainCliPath } from "./user-cli-discovery.js";

/** The installed program a search found. `key` holds the values that stand for its content: the paths and the real file's size and modification time. */
export interface InstalledCli {
  readonly candidate: string;
  readonly executable: string;
  readonly key: string;
}

export interface InstalledCliSteps<Checked> {
  /** Where to look, most specific first. */
  readonly candidates: () => readonly string[];
  /** The real file to start for a candidate that exists, or null when nothing runnable is there and the search goes on. Reads names only. */
  readonly resolve: (candidate: string) => Promise<string | null>;
  /** What has to hold before anything of the file runs. Absent where the program can be anything the person picked. */
  readonly admit?: (cli: InstalledCli) => Promise<void>;
  /** Asks the program itself what the runtime needs to know. */
  readonly qualify: (cli: InstalledCli) => Promise<Checked>;
  /** Runs after a passed check, for example to remove what earlier versions of Ave left behind. */
  readonly passed?: () => Promise<void>;
  /** An answer about the file itself is remembered while the file stays the same; anything else is asked again. */
  readonly isVerdict: (error: unknown) => boolean;
}

/** The file changed during its own check, twice in a row. */
export class InstalledCliUnsettledError extends Error {
  constructor() {
    super("The installed program keeps changing while it is checked");
    this.name = "InstalledCliUnsettledError";
  }
}

export function isAbsentPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** What Windows may start for a runtime: the file names it can run, and whether the program may lie on a network share. */
export interface WindowsCliFiles {
  readonly names: RegExp;
  readonly shares?: boolean;
}

/** An absolute path that names no device. */
export function isStartableCliPath(path: string, platform: NodeJS.Platform, windows: WindowsCliFiles): boolean {
  if (!isPlainCliPath(path)) return false;
  if (platform !== "win32") return isAbsolute(path);
  return windows.shares ? fullyQualifiedCliPath(path, platform) : win32.isAbsolute(path) && !path.startsWith("\\\\");
}

/** The real path of `candidate` when it is a file this system can start, else null: like a shell, a dangling link or a folder is passed over. */
export async function resolveRunnableFile(candidate: string, platform: NodeJS.Platform, windows: WindowsCliFiles): Promise<string | null> {
  if (!isStartableCliPath(candidate, platform, windows)) return null;
  try {
    const executable = await fs.realpath(candidate);
    if (!(await fs.stat(executable)).isFile()) return null;
    if (platform === "win32") return isStartableCliPath(executable, platform, windows) && windows.names.test(executable) ? executable : null;
    await fs.access(executable, fsConstants.X_OK);
    return executable;
  } catch {
    return null;
  }
}

export class InstalledCliCheck<Checked> {
  // The full check of the file seen last. Simultaneous callers share it, and it stands until the file changes.
  private check: { readonly key: string; readonly result: Promise<Checked | null>; passed: Checked | null } | null = null;

  constructor(private readonly steps: InstalledCliSteps<Checked>) {}

  /**
   * The program to start now with its passed check, or null when none is installed. A file whose values were not seen yet is checked first; one that
   * changes during its own check is checked once more. `assertCurrent` ends the call when its caller no longer wants the answer.
   */
  async current(assertCurrent: () => void = () => undefined): Promise<{ readonly executable: string; readonly checked: Checked } | null> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const cli = await this.find();
      assertCurrent();
      if (!cli) {
        this.check = null;
        return null;
      }
      const checked = await this.checkOnce(cli);
      assertCurrent();
      if (checked !== null) return { executable: cli.executable, checked };
    }
    throw new InstalledCliUnsettledError();
  }

  /** What is installed now, with its passed check while that stands. Runs nothing. */
  async peek(): Promise<{ readonly executable: string; readonly checked: Checked | null } | null> {
    const cli = await this.find();
    return cli && { executable: cli.executable, checked: this.check?.key === cli.key ? this.check.passed : null };
  }

  // The first candidate that can run decides: an unusable one is reported, never skipped for the next, so Ave does not run a different program than
  // the person's own shell would.
  private async find(): Promise<InstalledCli | null> {
    for (const candidate of this.steps.candidates()) {
      try {
        await fs.lstat(candidate);
      } catch (error) {
        if (isAbsentPath(error)) continue;
        throw error;
      }
      const executable = await this.steps.resolve(candidate);
      if (executable === null) continue;
      // The real file, not the candidate: a link keeps its own size and time when its target changes.
      const { size, mtimeMs } = await fs.stat(executable);
      return { candidate, executable, key: JSON.stringify([candidate, executable, size, mtimeMs]) };
    }
    return null;
  }

  private checkOnce(cli: InstalledCli): Promise<Checked | null> {
    if (this.check?.key === cli.key) return this.check.result;
    const check: NonNullable<typeof this.check> = { key: cli.key, result: this.fullCheck(cli), passed: null };
    this.check = check;
    const forget = () => { if (this.check === check) this.check = null; };
    check.result.then((checked) => {
      if (checked === null) forget();
      else check.passed = checked;
    }, (error: unknown) => { if (!this.steps.isVerdict(error)) forget(); });
    return check.result;
  }

  // Null when the file changed meanwhile.
  private async fullCheck(cli: InstalledCli): Promise<Checked | null> {
    const unchanged = async (): Promise<boolean> => (await this.find())?.key === cli.key;
    if (this.steps.admit) {
      await this.steps.admit(cli);
      if (!await unchanged()) return null;
    }
    const checked = await this.steps.qualify(cli);
    if (!await unchanged()) return null;
    await this.steps.passed?.();
    return checked;
  }
}
