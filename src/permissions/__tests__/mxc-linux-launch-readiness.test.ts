import { readFileSync } from "node:fs";
import * as ts from "typescript/unstable/ast";
import { expect, it } from "vitest";
import { parseSourceTexts } from "../../../scripts/lib/ts7-ast.mjs";

const LINUX = "permissions/mxc-linux.ts";
const ROOT = "permissions/mxc-runtime-root.ts";
const BUNDLED = "sandbox/wrap-bundled-command.ts";

// Audit boundaries include the call that can first allocate host state. Following the delegates
// catches guards hidden behind policy composition or staging. A changed prefix needs a route-wide
// guard moved into readiness, or an explicit finding that it depends on this invocation.
const LAUNCH_ENTRIES = [
  ["tools/mxc-posix-shell-launch.ts", "prepareMxcPosixShellLaunch", "egress.openProxy", "requireLinuxShellLaunchReadiness"],
  ["permissions/confined-child.ts", "spawnMxcConfinedChild", "linuxAdmission.createLinuxHolderStaging", "requireLinuxOnlineHolderLaunchReadiness"],
  [BUNDLED, "createHolderStaging", "mxcStagingParent", "requireLinuxOnlineHolderLaunchReadiness"],
  [BUNDLED, "spawnLinuxOfflineHolder", "createMxcRunStaging", "requireLinuxOfflineHolderLaunchReadiness"],
] as const;
const LAUNCH_DELEGATES = [
  [BUNDLED, "spawnMxcBundledHolder", "createHolderStaging"],
  [BUNDLED, "prepareMxcHolderStart", "createHolderStaging"],
  ["tools/shell-egress-admission.ts", "openShellEgressAdmission", "openHostEgressListener"],
  [LINUX, "linuxContainerPolicyModel", "requireLinuxSocketNamespace"],
  [LINUX, "linuxHolderPolicyModel", "linuxContainerPolicyModel"],
  [ROOT, "mxcStagingParent", "ensurePrivateDirectory"],
  [ROOT, "createMxcRunStaging", "selfOwner"],
  [ROOT, "createLinuxPrivateSockets", "makePrivateSocketDirectory"],
  ["permissions/holder-admission-linux.ts", "createLinuxHolderStaging", "createLinuxPrivateSockets"],
] as const;

const files = new Set([LINUX, ...[...LAUNCH_ENTRIES, ...LAUNCH_DELEGATES].map(([file]) => file)]);
const sources = parseSourceTexts(new Map([...files].map(file => [file, readFileSync(new URL(`../../${file}`, import.meta.url), "utf8")])));
const textOf = (node: ts.Node): string => node.getText().replace(/\s+/gu, " ");

function preflight(file: string, entry: string, endpoint?: string): string[] {
  const source = sources.get(file) as ts.SourceFile | undefined;
  const fn = source?.statements.find((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === entry);
  if (fn?.body === undefined) throw new Error(`Missing function: ${file} ${entry}`);
  const steps: string[] = [];
  let reachedEndpoint = false;
  function visit(node: ts.Node): void {
    if (reachedEndpoint || ts.isTypeNode(node)) return;
    const condition = ts.isIfStatement(node) ? node.expression : ts.isConditionalExpression(node) ? node.condition : undefined;
    if (condition !== undefined) steps.push(`? ${textOf(condition)}`);
    if (ts.isThrowStatement(node)) steps.push("throw");
    node.forEachChild(visit);
    if (!reachedEndpoint && ts.isCallExpression(node)) {
      const callee = textOf(node.expression);
      steps.push(callee);
      reachedEndpoint = callee === endpoint;
    }
  }
  visit(fn.body);
  if (endpoint !== undefined) expect(reachedEndpoint, `${entry} reaches ${endpoint}`).toBe(true);
  return steps;
}

it.each(LAUNCH_ENTRIES)("shares readiness before allocation in %s %s", (file, entry, endpoint, readiness) => {
  expect(preflight(LINUX, "isLinuxSocketFilterProven")).toContain(readiness);
  const steps = preflight(file, entry, endpoint);
  expect(steps).toContain(readiness);
  expect(steps.join("\n")).toMatchSnapshot();
});

it.each(LAUNCH_DELEGATES)("accounts for pre-allocation checks in %s %s", (file, entry, endpoint) => {
  expect(preflight(file, entry, endpoint).join("\n")).toMatchSnapshot();
});
