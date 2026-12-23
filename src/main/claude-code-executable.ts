import { authenticateClaudeCodeExecutable } from "./claude-code-authenticity.js";
import { openExecutableFile } from "./codex-executable-artifact.js";
import { assertCodexExecutableLocation, type CodexLocationTrustInputs } from "./codex-executable-location.js";
import { isNativeExecutableFile } from "./native-executable-format.js";

export class ClaudeCodeNativeRequiredError extends Error {
  constructor() {
    super("Native subscription runtime installation required");
    this.name = "ClaudeCodeNativeRequiredError";
  }
}

// Package-managed launchers and platform packages belong to the unsupported install route.
function isNpmInstallation(path: string): boolean {
  return /(?:^|\/)node_modules\/@anthropic-ai\/claude-code(?:-[^/]+)?(?:\/|$)/iu.test(path.replaceAll("\\", "/"));
}

// Only the default cask launcher and its versioned payload share the package manager's group-writable directories.
function sourceLocationTrust(candidate: string, source: string, platform: NodeJS.Platform): CodexLocationTrustInputs {
  const prefixes = platform === "darwin" ? ["/opt/homebrew", "/usr/local"]
    : platform === "linux" ? ["/home/linuxbrew/.linuxbrew"] : [];
  for (const prefix of prefixes) {
    const payload = source.slice(prefix.length).match(/^\/Caskroom\/(claude-code(?:@latest)?)\/(\d+\.\d+\.\d+)\/claude$/u);
    if (!source.startsWith(`${prefix}/`) || !payload
      || candidate !== `${prefix}/bin/claude` && candidate !== source) continue;
    const packageDirectory = `${prefix}/Caskroom/${payload[1]}`;
    return { groupWritableSourceDirectories: new Set([
      prefix, `${prefix}/bin`, `${prefix}/Caskroom`, packageDirectory, `${packageDirectory}/${payload[2]}`,
    ]) };
  }
  return {};
}

// Only native bytes from the publisher are admitted; scripts and package launchers are never probed or executed. `executable` is the real path of
// `candidate`, `tempDir` holds the verifier's own files, and `releaseFetch` carries Linux release-metadata requests.
export async function admitClaudeCodeExecutable(
  candidate: string,
  executable: string,
  tempDir: string,
  platform: NodeJS.Platform,
  releaseFetch: typeof fetch,
): Promise<void> {
  if (isNpmInstallation(candidate) || isNpmInstallation(executable) || /\.(?:cmd|bat|[cm]?js)$/iu.test(executable)) {
    throw new ClaudeCodeNativeRequiredError();
  }
  await assertCodexExecutableLocation(candidate, "native", sourceLocationTrust(candidate, executable, platform));
  const input = await openExecutableFile(executable);
  try {
    if (!await isNativeExecutableFile(input, platform, process.arch)) throw new ClaudeCodeNativeRequiredError();
  } finally { await input.close(); }
  await authenticateClaudeCodeExecutable(executable, tempDir, platform, process.arch, releaseFetch);
}
