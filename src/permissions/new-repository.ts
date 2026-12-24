import { lstatSync } from "node:fs";
import { join } from "node:path";

/** What a folder's own listing holds when a repository already lives in it; a bare one keeps its files, `HEAD` among them, in the folder itself. */
export const repositoryMarkers = (bare: boolean): readonly string[] => bare ? [".git", "HEAD"] : [".git"];

/** Whether this host folder has no repository of its own. A repository above it does not count; anything that cannot be read does. */
export function hostFolderHoldsNoRepository(folder: string, bare: boolean): boolean {
  return repositoryMarkers(bare).every((name) => {
    return hostPathIsAbsent(join(folder, name));
  });
}

export function hostPathIsAbsent(path: string): boolean {
  try { lstatSync(path); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
}

// Variables through which git runs a program or reads other settings, wherever the command gives one a value. The author's are none.
const GIT_PROGRAM_VARIABLE = /(?<!\w)(?:GIT_(?!(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL|DATE)\b|TERMINAL_PROMPT\b|MERGE_AUTOEDIT\b)\w+|EDITOR|VISUAL|PAGER|SSH_ASKPASS|HOME|XDG_CONFIG_HOME)["']?\s*=/iu;

/** Whether a command sets a variable that names a hook, helper, editor or other program for git. */
export function setsGitProgramVariable(command: string): boolean {
  return GIT_PROGRAM_VARIABLE.test(command);
}
