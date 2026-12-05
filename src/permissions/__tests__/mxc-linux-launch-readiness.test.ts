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

// Generic admission primitives also serve other backends and host launches.
const OTHER_CONSUMERS: Readonly<Record<string, readonly string[]>> = {
  [MANAGED_SEAL]: [
    "hooks/script-hook-runner.ts", "main/managed-child-processes.ts", "main/python-runtime.ts", "mcp/mcp-client.ts",
    "permissions/mxc-policy-pipe.ts", "permissions/mxc-shell-supervisor-client.ts", "permissions/windows-acl-grant-holder.ts",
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
    [CHILD, "spawnMxcConfinedChild", 2], [HOLDER, "createLinuxHolderStaging", 1],
    [LINUX, "detectHostMxcLinuxShellSupport", 1], [LINUX, "detectHostMxcLinuxHolderSupport", 1],
    [ROOT, "mxcSandboxHomesParent", 1],
    ["permissions/mxc-linux-placeholders.ts", "registryPath", 1],
    ["permissions/mxc-linux-placeholders.ts", "holderMarkerFolder", 1],
    ["permissions/mxc-background-shell-marker.ts", "recordMxcBackgroundShell", 1],
    ["permissions/mxc-background-shell-marker.ts", "retryMxcBackgroundShellStop", 1],
    ["permissions/mxc-background-shell-marker.ts", "sweepMxcBackgroundShells", 1],
  ],
  [PINS]: [
    [SHELL, "prepareMxcPosixShellLaunch", 3], [HOLDER, "startLinuxContainerHolder", 1],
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
  [SOCKET_CHECK]: [[ROOT, "requireLinuxSocketNamespace", 1], [ROOT, "createLinuxPrivateSockets", 2]],
  linuxSocketNamespaceLocation: [[ROOT, SOCKET_CHECK, 1]],
  assertPrivateSocketNamespace: [[ROOT, SOCKET_CHECK, 1], [ROOT, "establishLinuxSocketNamespace", 1]],
  assertSocketNamespaceHeld: [[ROOT, SOCKET_CHECK, 1], [ROOT, "createLinuxPrivateSockets", 1]],
};

const LAUNCH_ENTRIES = [
  [SHELL, "prepareMxcPosixShellLaunch", "requireLinuxShellLaunchReadiness", "openShellEgressAdmission"],
  [CHILD, "spawnMxcConfinedChild", "requireLinuxOnlineHolderLaunchReadiness", "captureLinuxHolderRows"],
  [BUNDLED, "createHolderStaging", "requireLinuxOnlineHolderLaunchReadiness", "mxcStagingParent"],
  [BUNDLED, "spawnLinuxOfflineHolder", "requireLinuxOfflineHolderLaunchReadiness", "createMxcRunStaging"],
] as const;

const sourceRoot = new URL("../../", import.meta.url);
const guardNames = Object.keys(ALLOWED_REFERENCES);
const guardText = new RegExp(guardNames.map(name => name === PINS ? "\\bvalidate\\b" : `\\b${name}\\b`).join("|"), "u");
const sourceTexts = new Map(readdirSync(sourceRoot, { recursive: true, encoding: "utf8" })
  .filter(file => /\.[cm]?tsx?$/u.test(file) && !/(?:^|[\\/])__tests__(?:[\\/]|$)/u.test(file))
  .map(file => file.replaceAll("\\", "/"))
  .map(file => [file, readFileSync(new URL(file, sourceRoot), "utf8")]));

function enclosingFunction(node: ts.Node): string {
  for (let parent = node.parent; parent !== undefined; parent = parent.parent) {
    if (ts.isFunctionDeclaration(parent)) return parent.name?.text ?? "";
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

function inspect(texts: ReadonlyMap<string, string>) {
  const launchFiles: readonly string[] = LAUNCH_ENTRIES.map(([file]) => file);
  const candidates = new Map([...texts].filter(([file, body]) => launchFiles.includes(file) || file === LINUX || guardText.test(body)));
  const sources = parseSourceTexts(candidates);
  const violations: string[] = [];
  const counts = new Map<string, number>();
  const calls = new Map<string, string[]>();
  for (const file of candidates.keys()) {
    const source = sources.get(file) as ts.SourceFile | undefined;
    if (source === undefined) throw new Error(`Readiness source check could not parse ${file}`);
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node)) {
        const key = `${file}:${enclosingFunction(node)}`;
        const names = calls.get(key) ?? [];
        names.push(ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : node.expression.getText());
        calls.set(key, names);
      }
      const guard = guardName(node);
      if (guard !== undefined && file !== READINESS && !OTHER_CONSUMERS[guard]?.includes(file)) {
        const owner = enclosingFunction(node);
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
    const order = calls.get(`${file}:${entry}`) ?? [];
    const gate = order.indexOf(readiness);
    if (gate === -1 || gate !== order.lastIndexOf(readiness) || gate >= order.indexOf(effect)) violations.push(`${file}:${entry}:shared gate`);
    if (!calls.get(`${LINUX}:isLinuxSocketFilterProven`)?.includes(readiness)) violations.push(`${LINUX}:isLinuxSocketFilterProven:${readiness}`);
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
