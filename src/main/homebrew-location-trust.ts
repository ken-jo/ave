import type { CodexLocationTrustInputs } from "./codex-executable-location.js";
import type { InstalledCli } from "./installed-cli.js";

/** Where the package manager puts one CLI below its prefix. */
export interface HomebrewCli {
  /** The name of its link in `<prefix>/bin`. */
  readonly command: string;
  readonly casks: readonly string[];
  /** The program below `Caskroom/<cask>/<version>/`. */
  readonly caskProgram: RegExp;
  /** The folder below `<prefix>/lib/node_modules/` its npm packages share. That is where the package manager's own npm installs global packages. */
  readonly npmScope?: string;
}

const DEFAULT_PREFIXES: Partial<Record<NodeJS.Platform, readonly string[]>> = {
  darwin: ["/opt/homebrew", "/usr/local"],
  linux: ["/home/linuxbrew/.linuxbrew"],
};

/**
 * The package manager lets the administrators' group write to its folders, which the location check refuses elsewhere. The one exception for every CLI: exactly
 * the folders between a default prefix and the CLI's own package, and only for a CLI found through that prefix. World-writable folders, writable
 * programs and other owners stay refused.
 */
export function homebrewLocationTrust(
  { candidate, executable }: Pick<InstalledCli, "candidate" | "executable">,
  platform: NodeJS.Platform,
  cli: HomebrewCli,
): CodexLocationTrustInputs {
  for (const prefix of DEFAULT_PREFIXES[platform] ?? []) {
    const launcher = `${prefix}/bin/${cli.command}`;
    const caskroom = `${prefix}/Caskroom`;
    if (executable.startsWith(`${caskroom}/`) && (candidate === launcher || candidate === executable)) {
      const [cask = "", version = "", ...program] = executable.slice(caskroom.length + 1).split("/");
      if (cli.casks.includes(cask) && /^\d+\.\d+\.\d+$/u.test(version) && cli.caskProgram.test(program.join("/"))) {
        return { groupWritableSourceDirectories: new Set([
          prefix, `${prefix}/bin`, caskroom, `${caskroom}/${cask}`, `${caskroom}/${cask}/${version}`,
        ]) };
      }
    }
    const modules = `${prefix}/lib/node_modules`;
    if (cli.npmScope && candidate === launcher && executable.startsWith(`${modules}/${cli.npmScope}/`)) {
      return { groupWritableSourceDirectories: new Set([prefix, `${prefix}/bin`, `${prefix}/lib`, modules]) };
    }
  }
  return {};
}
