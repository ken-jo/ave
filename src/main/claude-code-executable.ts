import { authenticateClaudeCodeExecutable } from "./claude-code-authenticity.js";
import { openExecutableFile } from "./codex-executable-artifact.js";
import { assertCodexExecutableLocation } from "./codex-executable-location.js";
import { homebrewLocationTrust, type HomebrewCli } from "./homebrew-location-trust.js";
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

const CLAUDE_HOMEBREW: HomebrewCli = { command: "claude", casks: ["claude-code", "claude-code@latest"], caskProgram: /^claude$/u };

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
  await assertCodexExecutableLocation(candidate, "native", homebrewLocationTrust({ candidate, executable }, platform, CLAUDE_HOMEBREW));
  const input = await openExecutableFile(executable);
  try {
    if (!await isNativeExecutableFile(input, platform, process.arch)) throw new ClaudeCodeNativeRequiredError();
  } finally { await input.close(); }
  await authenticateClaudeCodeExecutable(executable, tempDir, platform, process.arch, releaseFetch);
}
