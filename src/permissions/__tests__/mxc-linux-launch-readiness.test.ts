import { readdirSync, readFileSync } from "node:fs";
import * as ts from "typescript/unstable/ast";
import { expect, it } from "vitest";
import { parseSourceTexts } from "../../../scripts/lib/ts7-ast.mjs";

const READINESS = "permissions/mxc-linux-launch-readiness.ts";
const LINUX = "permissions/mxc-linux.ts";
const ROOT = "permissions/mxc-runtime-root.ts";
const SHELL = "tools/mxc-posix-shell-launch.ts";
const CHILD = "permissions/confined-child.ts";
const BUNDLED = "sandbox/wrap-bundled-command.ts";
const HOLDER = "permissions/holder-admission-linux.ts";
const HOLDER_LAUNCH = "permissions/mxc-linux-holder-launch.ts";
const SHELL_TOOLS = "tools/shell-tools.ts";

const MANAGED_SEAL = "assertManagedChildProcessAdmissionOpen";
const HOLDER_SEAL = "assertMxcHolderLifetimeAdmissionOpen";
const RUNTIME_ROOT = "requireMxcContainerStartRoot";
const PINS = "programs.validate";
const SOCKET_CHECK = "checkLinuxSocketNamespace";
const MASK_CHECK = "checkLinuxSocketNamespaceForMask";

// Generic admission primitives also serve other backends and host launches.
const OTHER_CONSUMERS: Readonly<Record<string, readonly string[]>> = {
  [MANAGED_SEAL]: [
    "hooks/script-hook-runner.ts", "main/managed-child-processes.ts", "main/ngrok-tunnel.ts", "main/python-runtime.ts", "mcp/mcp-client.ts",
    "permissions/mxc-policy-pipe.ts", "permissions/mxc-shell-supervisor-client.ts", "permissions/child-termination.ts",
    "permissions/windows-extension-launch.ts", "permissions/worker-spawn.ts",
  ],
  [RUNTIME_ROOT]: ["permissions/mxc-extension-process.ts", "permissions/mxc-macos.ts", "permissions/mxc-windows.ts", "tools/mxc-shell-launch.ts"],
};

// Side-effect checks are bounded by function and reference count. Boot probes are independent of launch readiness.
const ALLOWED_REFERENCES: Readonly<Record<string, readonly (readonly [string, string, number])[]>> = {
  [MANAGED_SEAL]: [
    [SHELL_TOOLS, "runPosixContainerShell", 1], [SHELL_TOOLS, "spawnBackground", 1],
    [SHELL_TOOLS, "spawnWithSandbox", 1], [SHELL_TOOLS, "spawnWithTimeout", 2],
    [SHELL_TOOLS, "parsePowerShellAst", 1], [SHELL_TOOLS, "spawnPowerShellWithSandbox", 1],
    [SHELL_TOOLS, "spawnPowerShellInMxc", 2], [SHELL_TOOLS, "spawnPowerShell", 1],
    [CHILD, "spawnMxcConfinedChild", 5], [CHILD, "spawnConfinedChild", 1],
    [BUNDLED, "spawnSeatbeltOfflineHolder", 2], [BUNDLED, "spawnLinuxOfflineHolder", 1],
  ],
  [HOLDER_SEAL]: [
    [CHILD, "spawnMxcConfinedChild", 2],
    ["permissions/mxc-holder-lifetime.ts", "registerMxcHolderLifetime", 1],
  ],
  [RUNTIME_ROOT]: [
    [SHELL, "assertShellRuntimeRoot", 1], [SHELL, "prepareMxcPosixShellLaunch", 2],
    ["permissions/windows-extension-start-integrity.ts", "requireExtensionRuntimeRoot", 1],
    [HOLDER, "createLinuxHolderStaging", 1],
    [LINUX, "detectHostMxcLinuxShellSupport", 1], [LINUX, "detectHostMxcLinuxHolderSupport", 1],
    [ROOT, "mxcSandboxHomesParent", 1], [ROOT, "mxcInstanceRootsOf", 1],
    // The journal and holder markers every instance shares, in the parent of the per-process roots.
    ["permissions/mxc-linux-placeholders.ts", "sharedStateFolder", 1],
    ["permissions/mxc-background-shell-marker.ts", "recordMxcBackgroundShell", 1],
    ["permissions/mxc-background-shell-marker.ts", "retryMxcBackgroundShellStop", 1],
    ["permissions/mxc-background-shell-marker.ts", "sweepMxcBackgroundShells", 1],
  ],
  [PINS]: [
    [SHELL, "prepareMxcPosixShellLaunch", 1], [SHELL, "checkBackend", 1], [SHELL, "start", 1],
    [HOLDER, "startLinuxContainerHolder", 1],
    [LINUX, "detectHostMxcLinuxShellSupport", 2], [LINUX, "runLinuxCanary", 2], [LINUX, "runLinuxHolderCanary", 1],
  ],
  assertEgressRelayServiceStarted: [],
  requireEgressRelayService: [
    ["permissions/egress-relay/relay.ts", "assertEgressRelayServiceStarted", 1],
    ["permissions/egress-relay/relay.ts", "openEgressRelay", 1],
  ],
  assertPrivateDirectory: [[ROOT, "assertMxcPosixStagingParentReady", 1], [ROOT, "ensurePrivateDirectory", 1]],
  selfOwner: [[ROOT, "assertMxcRunStagingOwnerAvailable", 1], [ROOT, "createMxcRunStaging", 1], [ROOT, "sweepMxcRunStaging", 1]],
  assertLinuxCaptureFolder: [[HOLDER_LAUNCH, "establishLinuxCaptureFolder", 1], [HOLDER_LAUNCH, "translateLinuxHolderRequest", 1]],
  assertLinuxHolderBwrapIdentity: [[HOLDER_LAUNCH, "startLinuxHolder", 1]],
  assertMxcPosixStagingParentReady: [],
  assertMxcRunStagingOwnerAvailable: [],
  [SOCKET_CHECK]: [[ROOT, MASK_CHECK, 1], [ROOT, "createLinuxPrivateSockets", 1]],
  [MASK_CHECK]: [[ROOT, "requireLinuxSocketNamespace", 1], [ROOT, "createLinuxPrivateSockets", 1]],
  linuxSocketNamespaceLocation: [[ROOT, SOCKET_CHECK, 1]],
  assertPrivateSocketNamespace: [[ROOT, SOCKET_CHECK, 1], [ROOT, "establishLinuxSocketNamespace", 1]],
  assertSocketNamespaceHeld: [[ROOT, SOCKET_CHECK, 1], [ROOT, "createLinuxPrivateSockets", 1]],
};

const LAUNCH_ENTRIES = [
  [SHELL, "prepareMxcPosixShellLaunch", "requireLinuxShellLaunchReadiness", "openShellEgressAdmission"],
  [CHILD, "spawnMxcConfinedChild", "requireLinuxOnlineHolderLaunchReadiness", "captureLinuxHolderRows"],
  [BUNDLED, "createHolderStaging", "requireLinuxOnlineHolderLaunchReadiness", "requireExtensionStagingParent"],
  [BUNDLED, "spawnLinuxOfflineHolder", "requireLinuxOfflineHolderLaunchReadiness", "createMxcRunStaging"],
] as const;

const sourceRoot = new URL("../../", import.meta.url);
const guardNames = Object.keys(ALLOWED_REFERENCES);
const guardText = new RegExp(guardNames.map(name => name === PINS ? "\\bvalidate\\b" : `\\b${name}\\b`).join("|"), "u");
const sourceTexts = new Map(readdirSync(sourceRoot, { recursive: true, encoding: "utf8" })
  .filter(file => /\.[cm]?tsx?$/u.test(file) && !/(?:^|[\\/])__tests__(?:[\\/]|$)/u.test(file))
  .map(file => file.replaceAll("\\", "/"))
  .map(file => [file, readFileSync(new URL(file, sourceRoot), "utf8")]));

function enclosingFunction(node: ts.Node, includeMethods: boolean): string {
  for (let parent = node.parent; parent !== undefined; parent = parent.parent) {
    if (ts.isFunctionDeclaration(parent)) return parent.name?.text ?? "";
    if (includeMethods && ts.isMethodDeclaration(parent)) return parent.name.getText();
  }
  return "";
}

function guardName(node: ts.Node): string | undefined {
  if (!ts.isIdentifier(node) && !ts.isStringLiteral(node)) return undefined;
  const parent = node.parent;
  if (ts.isFunctionDeclaration(parent) && parent.name === node) return undefined;
  if (node.text === "validate") {
    if (ts.isPropertyAccessExpression(parent) && parent.name === node ||
      ts.isElementAccessExpression(parent) && parent.argumentExpression === node) {
      if (/(?:^|\.)programs$/u.test(parent.expression.getText())) return PINS;
    }
    return undefined;
  }
  if (ts.isIdentifier(node) || ts.isElementAccessExpression(parent)) return guardNames.includes(node.text) ? node.text : undefined;
  return undefined;
}

function callName(call: ts.CallExpression): string {
  const callee = call.expression;
  if (ts.isPropertyAccessExpression(callee)) return guardName(callee.name) ?? callee.name.text;
  if (ts.isElementAccessExpression(callee)) return guardName(callee.argumentExpression) ?? callee.getText();
  return callee.getText();
}

function namespaceCheck(call: ts.CallExpression): string {
  const name = callName(call);
  if (name !== SOCKET_CHECK) return name;
  const [mode] = call.arguments;
  return call.arguments.length === 1 && mode !== undefined && ts.isStringLiteral(mode) ? `${name}:${mode.text}` : name;
}

function inspect(texts: ReadonlyMap<string, string>) {
  const launchFiles: readonly string[] = LAUNCH_ENTRIES.map(([file]) => file);
  const candidates = new Map([...texts].filter(([file, body]) => launchFiles.includes(file) || file === LINUX || guardText.test(body)));
  const sources = parseSourceTexts(candidates);
  const violations: string[] = [];
  const counts = new Map<string, number>();
  const calls = new Map<string, ts.CallExpression[]>();
  for (const file of candidates.keys()) {
    const source = sources.get(file) as ts.SourceFile | undefined;
    if (source === undefined) throw new Error(`Readiness source check could not parse ${file}`);
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node)) {
        const key = `${file}:${enclosingFunction(node, file === SHELL)}`;
        const entries = calls.get(key) ?? [];
        entries.push(node);
        calls.set(key, entries);
      }
      const guard = guardName(node);
      if (guard !== undefined && file !== READINESS && !OTHER_CONSUMERS[guard]?.includes(file)) {
        const owner = enclosingFunction(node, file === SHELL);
        const where = `${file}:${owner}:${guard}`;
        const importNode = ts.isImportSpecifier(node.parent) ? node.parent : undefined;
        const limit = ALLOWED_REFERENCES[guard]?.find(([path, fn]) => path === file && fn === owner)?.[2] ?? 0;
        if (importNode !== undefined) {
          if (importNode.propertyName !== undefined || !ALLOWED_REFERENCES[guard]?.some(([path]) => path === file)) {
            violations.push(`${where} import`);
          }
        } else {
          const count = (counts.get(where) ?? 0) + 1;
          counts.set(where, count);
          if (count > limit) violations.push(where);
        }
      }
      node.forEachChild(visit);
    }
    source.forEachChild(visit);
  }
  for (const [file, entry, readiness, effect] of LAUNCH_ENTRIES) {
    const order = calls.get(`${file}:${entry}`)?.map(callName) ?? [];
    const gate = order.indexOf(readiness);
    if (gate === -1 || gate !== order.lastIndexOf(readiness) || gate >= order.indexOf(effect)) violations.push(`${file}:${entry}:shared gate`);
    if (!calls.get(`${LINUX}:isLinuxSocketFilterProven`)?.map(callName).includes(readiness)) violations.push(`${LINUX}:isLinuxSocketFilterProven:${readiness}`);
  }

  for (const [file, owner, expected] of [
    [READINESS, "requireLinuxShellLaunchReadiness", [MASK_CHECK]],
    [READINESS, "requireLinuxOfflineHolderLaunchReadiness", [MASK_CHECK]],
    [READINESS, "requireLinuxOnlineHolderLaunchReadiness", [`${SOCKET_CHECK}:allocate`]],
    [ROOT, MASK_CHECK, [`${SOCKET_CHECK}:mask`]],
    [ROOT, "requireLinuxSocketNamespace", ["establishLinuxSocketNamespace", MASK_CHECK]],
    [ROOT, "createLinuxPrivateSockets", [MASK_CHECK, "establishLinuxSocketNamespace", "assertSocketNamespaceHeld",
      "makePrivateSocketDirectory", `${SOCKET_CHECK}:allocate`]],
  ] as const) {
    const effects = new Set(["establishLinuxSocketNamespace", "assertSocketNamespaceHeld", "makePrivateSocketDirectory"]);
    const actual = (calls.get(`${file}:${owner}`) ?? []).filter(call => {
      const name = callName(call);
      return name === SOCKET_CHECK || name === MASK_CHECK || effects.has(name);
    }).map(namespaceCheck);
    if (actual.length !== expected.length || actual.some((name, index) => name !== expected[index])) {
      violations.push(`${file}:${owner}:namespace boundary`);
    }
  }

  for (const [owner, expected] of [
    ["prepareMxcPosixShellLaunch", ["openShellEgressAdmission", "openProxy", "buildBubblewrapShellRequest", PINS, "mkdtemp"]],
    ["checkBackend", ["assertAdmission", PINS]],
    ["start", ["activate", PINS, "startMxcLinuxShell"]],
  ] as const) {
    const actual = calls.get(`${SHELL}:${owner}`)?.map(callName).filter(name => (expected as readonly string[]).includes(name)) ?? [];
    if (actual.length !== expected.length || actual.some((name, index) => name !== expected[index])) {
      violations.push(`${SHELL}:${owner}:executable pin boundary`);
    }
  }
  return violations;
}

it("restricts route guards to shared readiness and declared effect-time sites", () => {
  expect(inspect(sourceTexts)).toEqual([]);
});

it.each([
  [SHELL, "  const linux = process.platform", "  requireMxcContainerStartRoot();\n", `${SHELL}:prepareMxcPosixShellLaunch:${RUNTIME_ROOT}`],
  [ROOT, "    assertPrivateSocketNamespace(claimSocketNamespace(path), uid);", "    linuxSocketNamespaceLocation();\n",
    `${ROOT}:establishLinuxSocketNamespace:linuxSocketNamespaceLocation`],
] as const)("rejects a misplaced guard in %s", (file, anchor, guard, expected) => {
  const original = sourceTexts.get(file);
  if (original === undefined || !original.includes(anchor)) throw new Error(`Missing mutation anchor in ${file}`);
  const mutated = new Map(sourceTexts);
  mutated.set(file, original.replace(anchor, guard + anchor));
  expect(inspect(mutated)).toContain(expected);
});

it("rejects requiring held identity at the masking claim", () => {
  const original = sourceTexts.get(ROOT);
  const anchor = `establishLinuxSocketNamespace(${MASK_CHECK}())`;
  if (original === undefined || !original.includes(anchor)) throw new Error("Missing masking claim");
  const mutated = new Map(sourceTexts);
  mutated.set(ROOT, original.replace(anchor, 'establishLinuxSocketNamespace(checkLinuxSocketNamespace("allocate"))'));
  expect(inspect(mutated)).toContain(`${ROOT}:requireLinuxSocketNamespace:namespace boundary`);
});

it("rejects moving the shell pin check before egress admission", () => {
  const original = sourceTexts.get(SHELL);
  const pin = "  programs?.validate();\n";
  const admission = "  const egress = openShellEgressAdmission(";
  if (original === undefined || !original.includes(pin) || !original.includes(admission)) throw new Error("Missing shell boundary");
  const mutated = new Map(sourceTexts);
  mutated.set(SHELL, original.replace(pin, "").replace(admission, pin + admission));
  expect(inspect(mutated)).toContain(`${SHELL}:prepareMxcPosixShellLaunch:executable pin boundary`);
});
