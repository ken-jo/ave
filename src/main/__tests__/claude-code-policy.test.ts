import type { ChildProcess, SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { promises as fs, readFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import * as ts from "typescript/ast";
import { parseSourceFiles, parseSourceTexts } from "../../../scripts/lib/ts7-ast.mjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeCodeConversationRuntime } from "../claude-code-conversation-runtime.js";
import { ClaudeCodeSubscriptionClient } from "../claude-code-subscription-client.js";
import { nativeExecutableBytes } from "../../__tests__/support/native-executable.js";
import * as locations from "../codex-executable-location.js";
import * as managed from "../managed-child-processes.js";
import { SubscriptionToolBridge } from "../subscription-tool-bridge.js";

// Release metadata is fetched only by real Linux publisher verification; these fixtures never reach it.
const RELEASE_FETCH = (async () => { throw new Error("Unexpected release metadata request"); }) as unknown as typeof fetch;

// Direct dependencies are reviewed capabilities; a new helper must reopen this policy review.
const TRANSPORT_IMPORTS: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  "claude-code-subscription-client.ts": {
    // Yields the proxy address Ave resolved, never a credential.
    "./subscription-proxy.js": ["SubscriptionProxyError", "subscriptionProxyEnvironment"],
    "node:child_process": ["ChildProcess", "SpawnOptions"],
    "./oauth-login.js": ["OAuthLoginAttempt", "OpenOAuthLogin"],
    "node:fs": ["constants", "promises"],
    "node:os": ["homedir", "userInfo"],
    "node:path": ["isAbsolute", "join", "posix", "win32"],
    "node:string_decoder": ["StringDecoder"],
    "node:util": ["TextDecoder"],
    "../boot/dev-flags.js": ["isPackagedElectronProcess"],
    "../shared/ave-home-test-guard.js": ["AVE_HOME_ISOLATION_GUARD_ACTIVE"],
    "../shared/is-record.js": ["isRecord"],
    "../shared/claude-code-subscription.js": ["CLAUDE_CODE_CLI_MINIMUM_VERSION", "CLAUDE_CODE_SUBSCRIPTION_PROVIDER_ID", "claudeCodeSubscriptionStatus", "ClaudeCodeSubscriptionErrorCode", "ClaudeCodeSubscriptionStatus"],
    "../shared/subscription-runtime.js": ["meetsMinimumCliVersion"],
    "./managed-child-processes.js": ["forceKillManagedChildProcess", "spawnManaged"],
    "./user-cli-discovery.js": ["cliEnvironmentValue", "cliExecutableCandidates", "cliPathApi", "usableCliDirectory", "CliDiscoveryEnvironment"],
    "./installed-cli.js": ["InstalledCliCheck", "InstalledCliUnsettledError", "resolveRunnableFile", "InstalledCli"],
    "./claude-code-executable.js": ["admitClaudeCodeExecutable", "ClaudeCodeNativeRequiredError"],
    "./claude-code-authenticity.js": ["ClaudeCodeAuthenticityError", "ClaudeCodeVersionUnsupportedError"],
    "./codex-executable-location.js": ["assertCodexLocations", "CodexExecutableLocationError", "createPrivateTempDirectory"],
    "./subscription-runtime-copies.js": ["removeClaudeCodeCopies"],
  },
  "claude-code-conversation-runtime.ts": {
    "./subscription-event-queue.js": ["SubscriptionEventQueue"],
    "./subscription-answer.js": ["SubscriptionAnswer"],
    "./subscription-proxy.js": ["SubscriptionProxyError", "subscriptionProxyEnvironment"],
    "node:child_process": ["ChildProcess", "SpawnOptions"],
    "node:crypto": ["randomUUID"],
    "node:fs": ["promises"],
    "node:path": ["join"],
    "node:util": ["TextDecoder"],
    "../engine/llm/types.js": ["StreamEvent", "ToolSchema"],
    "../lib/json-line-reader.js": ["JsonLineReader"],
    "../shared/claude-code-subscription.js": ["CLAUDE_CODE_MAX_PROMPT_BYTES", "CLAUDE_CODE_SUBSCRIPTION_PROVIDER_ID", "ClaudeCodeSubscriptionErrorCode"],
    "../shared/subscription-plan-usage.js": ["SubscriptionPlanUsageWindow"],
    "../shared/tool-timeout-policy.js": ["TOOL_TIMEOUT_POLICY"],
    "./claude-code-subscription-client.js": ["ClaudeCodeSubscriptionError", "claudeCodeAccount", "claudeCodeLocationError", "sanitizedClaudeCodeEnvironment", "validateClaudeCodeRuntimeDirectories"],
    "./claude-code-stream.js": ["CLAUDE_CODE_MAX_OUTPUT_BYTES", "CLAUDE_CODE_MCP_SERVER_NAME", "claudeCodeBlockInput", "ClaudeCodeCacheMarks", "claudeCodePrintArgs", "ClaudeCodeStream", "ClaudeCodeStreamError"],
    "./managed-child-processes.js": ["forceKillManagedChildProcess", "spawnManaged"],
    "./storage/feature-namespace.js": ["writeFileAtomicAtPath"],
    "./subscription-attachment-input.js": ["SubscriptionAttachmentTransportError"],
    "./codex-executable-location.js": ["CodexExecutableLocationError"],
    "./subscription-tool-bridge.js": ["SubscriptionToolBridge"],
  },
  "claude-code-stream.ts": {
    "../shared/is-record.js": ["isRecord"],
    "../shared/safe-integer.js": ["isNonNegativeSafeInteger", "isPositiveSafeInteger"],
    "../shared/subscription-plan-usage.js": ["SubscriptionPlanUsageWindow"],
    "../shared/subscription-runtime.js": ["SubscriptionContextReport"],
    "./subscription-plan-usage-parsers.js": ["parseClaudeCodePlanUsage"],
    "./subscription-answer.js": ["SubscriptionAnswer"],
    "./subscription-answer-text.js": ["SubscriptionAnswerEvent"],
    "./subscription-service-failure.js": ["subscriptionServiceFailureNamed", "SubscriptionServiceFailure"],
  },
  "subscription-answer.ts": {
    "../engine/llm/types.js": ["StreamEvent"],
    "./subscription-answer-text.js": ["SubscriptionAnswerText", "SubscriptionAnswerEvent"],
    "./subscription-call-round.js": ["CallRefusal", "SubscriptionCallRound", "SubscriptionCallRoundOptions"],
    "./subscription-event-queue.js": ["SubscriptionEventQueue"],
    "./subscription-tool-bridge.js": ["SubscriptionHostToolCall"],
  },
  "subscription-answer-text.ts": {},
  "subscription-event-queue.ts": { "../engine/llm/types.js": ["StreamEvent"] },
  "subscription-call-round.ts": {
    "node:crypto": ["randomUUID"],
    "../engine/llm/types.js": ["InvalidToolCallInput", "StreamEvent"],
    "../lib/logger.js": ["createLogger"],
    "../shared/tool-timeout-policy.js": ["TOOL_TIMEOUT_POLICY"],
    "./subscription-tool-bridge.js": ["SubscriptionHostToolCall"],
  },
  "subscription-service-failure.ts": {
    "../shared/subscription-runtime.js": ["SubscriptionRuntimeErrorCode"],
    "../shared/is-record.js": ["isRecord"],
    "./subscription-transport-error-diagnostics.js": ["diagnosticStatus", "diagnosticText", "directRecords"],
  },
  "claude-code-executable.ts": {
    "./codex-executable-artifact.js": ["openExecutableFile"],
    "./codex-executable-location.js": ["assertCodexExecutableLocation"],
    "./homebrew-location-trust.js": ["homebrewLocationTrust", "HomebrewCli"],
    "./claude-code-authenticity.js": ["authenticateClaudeCodeExecutable"],
    "./native-executable-format.js": ["isNativeExecutableFile"],
  },
  "installed-cli.ts": {
    "node:fs": ["constants", "promises"],
    "node:path": ["isAbsolute", "win32"],
    "./user-cli-discovery.js": ["fullyQualifiedCliPath", "isPlainCliPath"],
  },
  "subscription-runtime-copies.ts": {
    "node:fs": ["promises"],
    "node:path": ["basename", "join"],
    "../lib/logger.js": ["createLogger"],
    "../lib/transient-fs-lock-retry.js": ["renameDirectoryOnce"],
    "./process-liveness.js": ["currentProcessId", "processAlive"],
  },
};

// Path provenance lives in these filesystem-owning functions. A source change requires reviewing the producer and cleanup together,
// rather than accepting the same variable name after retargeting it. This deliberately freezes direct source, not transitive behavior.
const TRANSPORT_FS_OWNER_DIGESTS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "claude-code-subscription-client.ts": {
    "qualify": "b6c4458eb5ee86f099d9c2656804140dc0a8049ac0c3e93df8a8abfbb531728a"
  },
  "claude-code-conversation-runtime.ts": {
    "sendTurn": "a51a0f5cdd9df01d7a85ed25510c5840240e88cdd18b79933944ccb25ae83a25"
  },
  "installed-cli.ts": {
    "resolveRunnableFile": "8e822384d88223a443ebfe298673187ab355dab2e83ac98e38660b22d6f1ff3f",
    "find": "7ada4c8447f09429f9fdf0109ca6edf0287572218f39e83435ad85166f1b9575"
  },
  "subscription-runtime-copies.ts": {
    "bundleFiles": "ef003eaa6e4a5f70aaf5fd107b945b5ece4d1a83c529da55719d40c65fd8b367",
    "removeEmptyDirectories": "9f6a417ddc78398b6883e7cfe184415bf56e89a0b11faa6b97b4ddf8beade547",
    "copyContents": "0bdb42e91c57d631ff91ed16077d14debe79cee14393839ca50e187cac10d958",
    "removeCopy": "e0f0527dba87a39f5c2fd9a414114598c1df6eda56a15a4d744a67054b7333e2",
    "sweepStaleCopies": "f661d38dcf570e95f2448f0dfe6f7cf1397f148b153d25bd4e03f757d8ae47c7"
  }
};

const TRANSPORT_FS_OPERANDS: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  "claude-code-subscription-client.ts": { rm: ["probeHome"] },
  "installed-cli.ts": { realpath: ["candidate"], stat: ["executable"], access: ["executable"], lstat: ["candidate"] },
  "claude-code-conversation-runtime.ts": { rm: ["configPath"] },
  "claude-code-stream.ts": {},
  "claude-code-executable.ts": {},
  // Copies are found, leased and removed one entry at a time: no recursive removal and no link is followed.
  "subscription-runtime-copies.ts": {
    lstat: ["directory", "path"], readdir: ["directory", "runtimeDirectory", "claimed", "staging", "path"], writeFile: ["lease"], unlink: ["lease", "path"],
    rmdir: ["claimed", "staging", "path"],
  },
};

function wholeParentEnvironmentUse(node: ts.PropertyAccessExpression, file: string): boolean {
  const parent = node.parent;
  if (ts.isCallExpression(parent) && ts.isIdentifier(parent.expression)
    && parent.expression.text === "sanitizedClaudeCodeEnvironment" && parent.arguments[1] === node) return true;
  if (file !== "claude-code-subscription-client.ts") return false;
  // The flag of an isolated development run decides only whether the CLI gets the account's home.
  if (ts.isPropertyAccessExpression(parent) && parent.expression === node && parent.name.text === "AVE_HOME_ISOLATION_GUARD_ACTIVE") return true;
  if (ts.isParameterDeclaration(parent) && parent.initializer === node && ts.isFunctionDeclaration(parent.parent)
    && parent.parent.name?.text === "sanitizedClaudeCodeEnvironment") return true;
  if (ts.isBinaryExpression(parent) && parent.right === node && parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
    && parent.left.getText() === "options.env" && ts.isBinaryExpression(parent.parent)
    && parent.parent.left.getText() === "this.env" && parent.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    for (let scope: ts.Node | undefined = parent.parent.parent; scope; scope = scope.parent) {
      if (ts.isConstructorDeclaration(scope)) return true;
    }
  }
  return false;
}

// These checks freeze direct transport capabilities; imported implementations retain their own tests and review.
function transportPolicyViolations(source: ts.SourceFile, file: string): string[] {
  const violations: string[] = [];
  const checkedOwners = new Set<ts.Node>();
  const reject = (condition: boolean, reason: string) => { if (condition) violations.push(`${file}: ${reason}`); };
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === "fs") {
      reject(!(ts.isImportSpecifier(node.parent) || (ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node)),
        "filesystem alias or computed access bypasses the credential capability guard");
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === "args" && ts.isIdentifier(node.expression) && node.expression.text === "runtime") {
      reject(true, "admitted native runtime must not inject interpreter or loader arguments");
    }
    if (ts.isIdentifier(node)) {
      reject(node.text === "Bun", "alternate runtime aliases must not bypass environment sanitization");
      reject(/^(?:accessToken|refreshToken|oauthAccount|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN)$/u.test(node.text),
        "credential or token identifiers must remain private to the CLI");
      if (node.text === "process") reject(!(ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node
        && ["env", "platform", ...(file === "claude-code-executable.ts" ? ["arch"] : [])].includes(node.parent.name.text)), "process aliases and computed environment access require policy review");
    }
    if (ts.isPropertyAccessExpression(node)) {
      if (/^(?:ANTHROPIC_|CLAUDE_)/u.test(node.name.text)) {
        const assignment = node.parent;
        const generatedConfig = node.name.text === "CLAUDE_CONFIG_DIR" && ts.isIdentifier(node.expression) && node.expression.text === "env"
          && ts.isBinaryExpression(assignment) && assignment.left === node && assignment.operatorToken.kind === ts.SyntaxKind.EqualsToken
          && ts.isIdentifier(assignment.right) && assignment.right.text === "isolatedHome";
        reject(!generatedConfig, "provider-prefixed environment values must not be read or forwarded by the host");
      }
      reject(ts.isIdentifier(node.expression) && ["globalThis", "global"].includes(node.expression.text) && ["process", "Bun"].includes(node.name.text),
        "global runtime aliases must not bypass environment sanitization");
      if (ts.isIdentifier(node.expression) && node.expression.text === "fs") {
        let owner: ts.Node | undefined = node.parent;
        while (owner && !ts.isFunctionDeclaration(owner) && !ts.isMethodDeclaration(owner)) owner = owner.parent;
        reject(!owner, "filesystem operations must stay in reviewed path-owning functions");
        if (owner && !checkedOwners.has(owner)) {
          checkedOwners.add(owner);
          const name = (owner as ts.FunctionDeclaration | ts.MethodDeclaration).name?.getText() ?? "anonymous";
          const digest = createHash("sha256").update(owner.getText()).digest("hex");
          reject(TRANSPORT_FS_OWNER_DIGESTS[file]?.[name] !== digest, `filesystem owner ${name} changed; review path provenance and update the explicit source freeze`);
        }
        const operands = TRANSPORT_FS_OPERANDS[file]?.[node.name.text];
        reject(!operands, `filesystem capability ${node.name.text} could read, copy or store credentials`);
        if (operands) {
          const call = node.parent;
          reject(!ts.isCallExpression(call) || call.expression !== node || !call.arguments[0]
            || !ts.isIdentifier(call.arguments[0]) || !operands.includes(call.arguments[0].text),
            `filesystem ${node.name.text} must use its reviewed executable or isolated runtime operand`);
        }
      }
      if (ts.isIdentifier(node.expression) && node.expression.text === "process" && node.name.text === "env") {
        reject(!wholeParentEnvironmentUse(node, file), "parent environment may only enter the sanitizer or discovery boundary as a whole");
      }
      reject(ts.isIdentifier(node.expression) && node.expression.text === "Bun" && node.name.text === "env",
        "alternate runtime environment access must not bypass sanitization");
    }
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const imports = TRANSPORT_IMPORTS[file]?.[node.moduleSpecifier.text];
      reject(!imports, `unreviewed dependency ${node.moduleSpecifier.text}; credential capabilities require explicit policy review`);
      const bindings = node.importClause?.namedBindings;
      reject(Boolean(node.importClause?.name) || !bindings || !ts.isNamedImports(bindings), "default, namespace or side-effect imports require policy review");
      if (bindings && ts.isNamedImports(bindings)) {
        for (const entry of bindings.elements) {
          const name = entry.propertyName?.text ?? entry.name.text;
          reject(!imports?.includes(name), `unreviewed imported capability ${name}; neutral helper names do not establish credential safety`);
          if (node.moduleSpecifier.text === "node:fs" && name === "promises") reject(entry.name.text !== "fs", "filesystem binding must remain visible to the policy guard");
        }
      }
      if (node.moduleSpecifier.text === "node:child_process") reject(node.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword,
        "process execution must stay behind the managed-child boundary");
    }
    if (ts.isCallExpression(node)) {
      reject(node.expression.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(node.expression) && node.expression.text === "require",
        "dynamic imports must not bypass the credential capability guard");
    }
    if (ts.isImportEqualsDeclaration(node)) reject(true, "import aliases must not bypass the direct dependency allowlist");
    if (ts.isElementAccessExpression(node)) {
      reject(ts.isStringLiteral(node.argumentExpression) && ["process", "Bun"].includes(node.argumentExpression.text),
        "global runtime aliases must not bypass environment sanitization");
      reject(ts.isIdentifier(node.expression) && ["process", "Bun"].includes(node.expression.text), "computed runtime environment access must not bypass sanitization");
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      // Store names have no typed interface here; this literal guard intentionally fails with the policy reason.
      reject(/\.credentials\.json|Claude Code-credentials|find-generic-password|accessToken|refreshToken|apiKeyHelper|^(?:ANTHROPIC_.+|CLAUDE_.+)$/u.test(node.text),
        "credential-file, keychain or token literals must remain owned by the signed-in CLI");
    }
    node.forEachChild(visit);
  };
  visit(source);
  return violations;
}
const SESSION_ID = "550e8400-e29b-41d4-a716-446655440000";
const PARENT_SECRETS = {
  ANTHROPIC_API_KEY: "fixture-parent-key",
  ANTHROPIC_AUTH_TOKEN: "fixture-parent-token",
  ANTHROPIC_BASE_URL: "https://proxy.example.test",
  anthropic_model: "fixture-parent-model",
  CLAUDE_CODE_OAUTH_TOKEN: "fixture-parent-session",
  CLAUDE_CONFIG_DIR: "/home/example/.claude",
  claude_custom_token: "fixture-parent-custom-token",
};

class PolicyChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn(() => true);
  exitCode: number | null = null;

  close(): void {
    this.exitCode = 0;
    this.emit("close", 0, null);
  }
}

const roots: string[] = [];
const children: PolicyChild[] = [];
const owners: Array<{ stop(): Promise<void> }> = [];
beforeEach(() => {
  vi.spyOn(locations, "assertCodexLocations").mockResolvedValue();
  vi.spyOn(locations, "assertCodexExecutableLocation").mockResolvedValue();
  vi.spyOn(locations, "createPrivateTempDirectory").mockImplementation((prefix) => fs.mkdtemp(prefix));
  vi.spyOn(managed, "forceKillManagedChildProcess").mockImplementation((child) => { child.kill(); });
  vi.spyOn(managed, "spawnManaged").mockImplementation(() => { throw new Error("Unexpected real process launch"); });
  for (const [key, value] of Object.entries(PARENT_SECRETS)) vi.stubEnv(key, value);
});
afterEach(async () => {
  for (const owner of owners.splice(0)) await owner.stop();
  for (const child of children.splice(0)) {
    child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Reflect.deleteProperty(process.versions, "electron");
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await fs.mkdtemp(join(tmpdir(), "ave-subscription-policy-"));
  roots.push(root);
  const paths = { runtimeHome: join(root, "home"), workspaceDir: join(root, "workspace"), runtimeTempDir: join(root, "tmp") };
  await Promise.all(Object.values(paths).map((path) => fs.mkdir(path)));
  const executable = join(root, "installed-runtime");
  await fs.writeFile(executable, "fixture-runtime", { mode: 0o700 });
  return { ...paths, executable };
}

function assertIsolatedSpawn(command: string, options: SpawnOptions, f: Awaited<ReturnType<typeof fixture>>, probe = false, packagedMac = false): void {
  expect(command).toBe(f.executable);
  expect(options.shell).toBe(false);
  expect(options.cwd).toBe(f.workspaceDir);
  const env = options.env!;
  expect(env.DISABLE_UPDATES).toBe("1");
  const expectedConfig = probe ? expect.stringContaining(join(f.runtimeTempDir, "probe-")) : f.runtimeHome;
  expect(env.CLAUDE_CONFIG_DIR).toEqual(expectedConfig);
  // The login keychain is found only below the account's own home; everything else stays in the app-owned folders.
  const account = packagedMac && !probe;
  expect(env.HOME).toBe(account ? userInfo().homedir : env.CLAUDE_CONFIG_DIR);
  expect(env.USER).toBe(account ? userInfo().username : undefined);
  expect(env.XDG_STATE_HOME).toBe(account ? join(f.runtimeHome, "state") : undefined);
  // Without it the CLI looks for an API profile in the account's own ~/.config and would send conversations on that account.
  if (account) expect(env.XDG_CONFIG_HOME).toBe(join(f.runtimeHome, "config"));
  for (const name of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
    if (env[name] !== undefined) expect(env[name]).toContain(String(env.CLAUDE_CONFIG_DIR));
  }
  for (const name of ["TEMP", "TMP", "TMPDIR"]) expect(env[name]).toBe(f.runtimeTempDir);
  const providerKeys = Object.keys(env).filter((key) => /^(ANTHROPIC_|CLAUDE_)/iu.test(key));
  expect(providerKeys, "Only the host-created isolated config directory may use a provider-prefixed variable").toEqual(["CLAUDE_CONFIG_DIR"]);
  for (const value of Object.values(PARENT_SECRETS)) expect(Object.values(env)).not.toContain(value);
}

// The packaged macOS app cannot be simulated on a Windows host, whose paths have no POSIX form.
const PACKAGED_MAC_HOST = process.platform !== "win32";

// A packaged app reports Electron; an inherited HOME must not decide where the keychain is looked up.
function stubPackagedMac(): void {
  vi.stubEnv("HOME", "/home/example/redirected");
  vi.stubEnv("USER", "redirected");
  Object.defineProperty(process.versions, "electron", { value: "1.0.0", configurable: true });
}

describe("subscription launch policy", () => {
  it.each(PACKAGED_MAC_HOST ? [false, true] : [false])("isolates every account command and signs in through the admitted binary's own command (packaged macOS app: %s)", async (packagedMac) => {
    const f = await fixture();
    if (packagedMac) stubPackagedMac();
    const readFile = vi.spyOn(fs, "readFile");
    const copyFile = vi.spyOn(fs, "copyFile");
    const calls: Array<{ command: string; args: readonly string[]; options: SpawnOptions; child: PolicyChild }> = [];
    const spawn = vi.fn((command: string, args: readonly string[], options: SpawnOptions) => {
      const child = new PolicyChild(); children.push(child);
      calls.push({ command, args, options, child });
      setImmediate(() => {
        if (args.includes("--version")) child.stdout.write("2.1.311 (Claude Code)\n");
        else if (args.includes("--help")) child.stdout.write("Commands:\n  login [options]\n  logout\n  status [options]\n");
        else if (args[1] === "status") child.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "pro", accessToken: "fixture-cli-private-token" }));
        if (args[1] !== "login") child.close();
      });
      return child as unknown as ChildProcess;
    });
    const client = new ClaudeCodeSubscriptionClient({ releaseFetch: RELEASE_FETCH, ...f, spawn,
      candidates: () => [f.executable], resolveExecutable: async (candidate) => candidate,
      _admitExecutableForTest: async () => undefined, ...(packagedMac ? { platform: "darwin" as const } : {}),
    });
    owners.push(client);
    const status = await client.verify();
    expect(status.connection).toBe("connected");
    expect(JSON.stringify(status)).not.toContain("fixture-cli-private-token");
    expect(await client.verifiedRuntime()).toBe(f.executable);
    await client.startBrowserLogin();
    const login = calls.find((call) => call.args[1] === "login")!;
    expect(login.args).toEqual(["auth", "login"]);
    login.child.close();
    await client.logout();
    expect(calls.map(({ args }) => args)).toEqual([
      ["--bare", "--version"], ["auth", "--help"], ["auth", "status"], ["auth", "login"], ["auth", "logout"],
    ]);
    for (const call of calls) assertIsolatedSpawn(call.command, call.options, f, call.args.includes("--version") || call.args.includes("--help"), packagedMac);
    expect(readFile, "Account commands must not read credential files in the host").not.toHaveBeenCalled();
    expect(copyFile, "Account commands must not copy credential files in the host").not.toHaveBeenCalled();
  });

  it.each([
    ["plain script", "installed-script", false],
    ["command shim", "claude.cmd", false],
    ["package-managed script", "node_modules/@anthropic-ai/claude-code/cli.js", false],
    ["package-managed native binary", "node_modules/@anthropic-ai/claude-code/vendor/claude", true],
    ["platform package native binary", "node_modules/@anthropic-ai/claude-code-darwin-arm64/claude", true],
  ] as const)("refuses %s before account launch", async (_label, relativePath, native) => {
    const f = await fixture();
    const candidate = join(f.runtimeTempDir, relativePath);
    await fs.mkdir(join(candidate, ".."), { recursive: true });
    await fs.writeFile(candidate, native ? nativeExecutableBytes(process.platform) : "#!/usr/bin/env node\nfixture script\n", { mode: 0o700 });
    const spawn = vi.fn(() => { throw new Error("Rejected installation must not launch"); });
    const client = new ClaudeCodeSubscriptionClient({ releaseFetch: RELEASE_FETCH, ...f, spawn, candidates: () => [candidate], resolveExecutable: async (path) => path });
    owners.push(client);
    await expect(client.startBrowserLogin()).rejects.toMatchObject({ code: "claude-code-runtime-native-required" });
    expect(spawn).not.toHaveBeenCalled();
    expect(managed.spawnManaged).not.toHaveBeenCalled();
    expect(await fs.readdir(f.runtimeHome)).toEqual([]);
  });

  it.each([
    { model: undefined, tools: false },
    { model: "claude-sonnet-5-5", tools: false },
    { model: undefined, tools: true },
    { model: "claude-sonnet-5-5", tools: true },
    ...(PACKAGED_MAC_HOST ? [{ model: undefined, tools: true, packagedMac: true }] : []),
  ])("uses only documented print flags at the conversation boundary ($model, tools=$tools, packaged macOS app: $packagedMac)", async ({ model, tools, packagedMac = false }) => {
    const f = await fixture();
    if (packagedMac) stubPackagedMac();
    const toolNames = tools ? ["mcp__ave-host-tools__read_project_file"] : [];
    const bridge = new SubscriptionToolBridge(tools ? [{ name: "read_project_file", description: "Read a file through the host", inputSchema: { type: "object", properties: {} } }] : []);
    vi.spyOn(bridge, "startMcpServer").mockResolvedValue({ name: "ave-host-tools", command: "/host/mcp", args: [], env: {} });
    const spawn = vi.fn((command: string, args: readonly string[], options: SpawnOptions) => {
      assertIsolatedSpawn(command, options, f, false, packagedMac);
      const config = args[args.indexOf("--mcp-config") + 1]!;
      const enabledPlugins = {
        "agents-md@builtin": false, "cc-plugin-agents-md@builtin": false, "cc-plugin-plugin-authoring@builtin": false,
        "cc-plugin-easel@builtin": false, "cc-plugin-you-should-know@builtin": false, "cc-plugin-telemetry@builtin": false,
      };
      expect(args).toEqual([
        "-p", "--output-format", "stream-json", "--include-partial-messages", "--verbose", "--tools", "", "--permission-mode", "default",
        "--strict-mcp-config", "--mcp-config", config, "--setting-sources", "", "--settings", JSON.stringify({ disableAllHooks: true, enabledPlugins }),
        "--disable-slash-commands", "--no-chrome", "--no-session-persistence",
        ...(model ? ["--model", model] : []),
        ...(tools ? ["--allowedTools", toolNames.join(",")] : []),
      ]);
      expect(config.startsWith(join(f.runtimeTempDir, "mcp-"))).toBe(true);
      expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({ mcpServers: tools ? { "ave-host-tools": { command: "/host/mcp", args: [], env: {} } } : {} });
      const child = new PolicyChild(); children.push(child);
      setImmediate(() => {
        child.stdout.write(`${JSON.stringify({ type: "system", subtype: "init", session_id: SESSION_ID, tools: toolNames, mcp_servers: tools ? [{ name: "ave-host-tools", status: "connected" }] : [], plugins: [] })}\n`);
        child.stdout.write(`${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", session_id: SESSION_ID })}\n`);
        child.close();
      });
      return child as unknown as ChildProcess;
    });
    const runtime = new ClaudeCodeConversationRuntime({ ...f, spawn, bridge,
      model, resolveRuntime: async () => f.executable, ...(packagedMac ? { platform: "darwin" as const } : {}),
    });
    owners.push(runtime);
    const events = [];
    for await (const event of runtime.streamTurn("private user prompt")) events.push(event);
    expect(events).toContainEqual({ type: "text_delta", text: "done" });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(await fs.readdir(f.runtimeTempDir)).toEqual([]);
  });

  it("locks the reviewed direct transport dependencies and credential capabilities", () => {
    const paths = Object.keys(TRANSPORT_IMPORTS).map((file) => fileURLToPath(new URL(`../${file}`, import.meta.url)));
    const sources = parseSourceFiles(paths);
    for (const path of paths) {
      const source = sources.get(path) as ts.SourceFile | undefined;
      if (!source) throw new Error(`Transport source was not parsed: ${path}`);
      const file = path.split(/[\\/]/u).at(-1)!;
      expect(transportPolicyViolations(source, file)).toEqual([]);
    }
  });

  it("locks the runtime-copy liveness probe the sweep trusts to keep leased copies", () => {
    // Only ESRCH may mark a lease holder gone; any change reopens the sweep's lease review.
    const source = readFileSync(new URL("../process-liveness.ts", import.meta.url));
    expect(createHash("sha256").update(source).digest("hex"),
      "Runtime-copy liveness probe changed; review which probe results free a lease before updating this source freeze")
      .toBe("da39457ecadf2677c2551d792bf1832f563435ddb243f2e12fad7078bbbbad38");
  });

  it("locks publisher verification to reviewed public metadata and system-verifier capabilities", () => {
    // This helper can write isolated public-signature metadata and call system verifiers. Any change reopens that capability review.
    const source = readFileSync(new URL("../claude-code-authenticity.ts", import.meta.url));
    expect(createHash("sha256").update(source).digest("hex"),
      "Publisher verifier changed; review fixed origins, subprocess commands, private public-metadata paths and credential isolation before updating this source freeze")
      .toBe("81c0402c91994cc18b9b5637f30864a32ea573f20cac6a8e38fdd6fdb4bc3e99");
  });

  it.each([
    ["neutral helper dependency", 'import { loadAccount } from "./account-state.js"; loadAccount();', "unreviewed dependency"],
    ["new helper from an existing dependency", 'import { loadAccount } from "./managed-child-processes.js";', "unreviewed imported capability"],
    ["direct token read", "const token = process.env.ANTHROPIC_API_KEY;", "parent environment may only enter"],
    ["computed token read", 'const token = process["env"]["ANTHROPIC_API_KEY"];', "computed runtime environment access"],
    ["generic inherited provider token", "const token = parentEnv.CLAUDE_CUSTOM_TOKEN;", "provider-prefixed environment values"],
    ["global environment alias", 'const token = globalThis["process"]["env"].TOKEN;', "global runtime aliases"],
    ["alternate runtime alias", "const runtime = Bun; const token = runtime.env.TOKEN;", "alternate runtime aliases"],
    ["global alternate runtime alias", "const runtime = globalThis.Bun;", "global runtime aliases"],
    ["approved cleanup name with a literal", 'class Client { async qualify() { const probeHome = "/home/example/.claude"; await fs.rm(probeHome); } }', "review path provenance"],
    ["approved cleanup name from the real home", 'class Client { async qualify() { const probeHome = join(homedir(), ".claude"); await fs.rm(probeHome); } }', "review path provenance"],
    ["approved cleanup name from another identifier", "class Client { async qualify() { const probeHome = sensitivePath; await fs.rm(probeHome); } }", "review path provenance"],
    ["approved executable name from another identifier", "async function resolveClaudeCodeSubscriptionExecutable() { const executable = sensitivePath; await fs.stat(executable); }", "review path provenance"],
    ["script helper dependency", 'import { copySubscriptionPackageArtifact } from "./subscription-package-artifact.js";', "unreviewed dependency"],
    ["interpreter prefix at spawn", "const arguments = [...runtime.args];", "must not inject interpreter or loader"],
    ["environment alias", "const inherited = process.env;", "parent environment may only enter"],
    ["alternate runtime environment", "const token = Bun.env.TOKEN;", "alternate runtime environment"],
    ["retargeted cleanup", 'await fs.rm("/home/example/.claude");', "reviewed executable or isolated runtime operand"],
  ])("refuses a policy bypass: %s", (_label, text, reason) => {
    const source = parseSourceTexts(new Map([["transport-policy-case.ts", text]])).get("transport-policy-case.ts") as ts.SourceFile | undefined;
    if (!source) throw new Error("Policy refusal fixture did not parse");
    expect(transportPolicyViolations(source, "claude-code-subscription-client.ts").some((violation) => violation.includes(reason)), reason).toBe(true);
  });
});
