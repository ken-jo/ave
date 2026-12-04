import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { isCallExpression, isFunctionDeclaration, isIdentifier, isPropertyAccessExpression, isStringLiteral, isVariableDeclaration } from "typescript/unstable/ast";
import { parseSourceTexts } from "../../scripts/lib/ts7-ast.mjs";

const SOURCE_ROOT = fileURLToPath(new URL("../../src/", import.meta.url));
const texts = new Map();
const nativeModules = [];
const configModules = [];
const producers = [
  ["permissions/asrt-sandbox.ts", "buildSandboxConfig", "admitFilesystemPolicy"],
  ["permissions/asrt-sandbox.ts", "buildPerCommandSandboxCustomConfig", "admitFilesystemPolicy"],
  ["permissions/asrt-sandbox.ts", "grantWindowsWorkerFilesystemAccess", "grantWindowsWorkerFilesystemAccessInTurn"],
  ["permissions/asrt-sandbox.ts", "grantWindowsWorkerFilesystemAccessInTurn", "grantWindowsWorkerFilesystemAccessTurnBody"],
  ["permissions/asrt-sandbox.ts", "grantWindowsWorkerFilesystemAccessTurnBody", "admitFilesystemPolicy"],
  ["permissions/worker-spawn.ts", "spawnWorker", "spawnContainedWorker"],
  ["permissions/worker-spawn.ts", "spawnContainedWorker", "spawnMxcBundledHolder"],
  ["plugins/isolation/out-of-process-plugin.ts", "createOutOfProcessPluginFactory", "spawnMxcPluginChild"],
  ["plugins/isolation/mxc-plugin-child.ts", "spawnMxcPluginChild", "spawnMxcConfinedChild"],
  ["main/memory-map/inference-child-win32.ts", "spawnInferenceChild", "spawnMxcBundledHolder"],
  ["sandbox/wrap-bundled-command.ts", "spawnMxcBundledHolder", "spawnMxcConfinedChild"],
  ["permissions/confined-child.ts", "composeFilesystem", "admitMxcExtensionFilesystem"],
  ["permissions/asrt-sandbox.ts", "admitMxcExtensionFilesystem", "admitMxcExtensionFilesystemInSnapshot"],
  ["permissions/asrt-sandbox.ts", "admitMxcExtensionFilesystemInSnapshot", "admitFilesystemPolicy"],
  ["permissions/windows-acl-grant-holder.ts", "holdWindowsFilesystemGrant", "grantWindowsWorkerFilesystemAccess"],
  ["sandbox/wrap-bundled-command.ts", "spawnWindowsBundledProcess", "holdWindowsFilesystemGrant"],
];
function walk(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === "__tests__") continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (/\.tsx?$/.test(entry.name)) {
      const module = relative(SOURCE_ROOT, path).replace(/\\/g, "/");
      const text = readFileSync(path, "utf8");
      if (text.includes("grantWindowsAcl")) nativeModules.push(module);
      if (text.includes("SandboxManager.updateConfig")) configModules.push(module);
      if (text.includes("grantWindowsAcl") || producers.some(([file]) => file === module)) texts.set(module, text);
    }
  }
}
walk(SOURCE_ROOT);
const sources = parseSourceTexts(texts);
assert.equal(sources.size, texts.size, "Every boundary source must parse");
function descendants(node) {
  const nodes = [];
  const visit = child => { nodes.push(child); child.forEachChild(visit); };
  visit(node);
  return nodes;
}
function callsIn(module, name) {
  // The implementation, not an overload signature: only it has a body.
  const declaration = descendants(sources.get(module)).find(node =>
    ((isFunctionDeclaration(node) && node.body !== undefined) || (isVariableDeclaration(node) && node.initializer !== undefined))
    && node.name?.text === name);
  assert.ok(declaration, `${module}: ${name}`);
  return descendants(declaration).filter(isCallExpression).map(call => isIdentifier(call.expression) ? call.expression.text
    : isPropertyAccessExpression(call.expression) ? call.expression.name.text : undefined);
}
function assertCallBefore(calls, earlier, later) {
  const first = calls.indexOf(earlier);
  const second = calls.indexOf(later);
  assert.ok(first >= 0 && second > first, `${earlier} must precede ${later}`);
}
test("native ACL grants have one producer admitted before account lookup", () => {
  assert.deepEqual(nativeModules, ["permissions/asrt-sandbox.ts"]);
  assert.deepEqual(configModules, ["permissions/asrt-sandbox.ts"]);
  const references = descendants(sources.get(nativeModules[0])).filter(node => (isIdentifier(node) || isStringLiteral(node)) && node.text === "grantWindowsAcl");
  // One import binding and one call: aliasing, namespace calls and additional native producers change this inventory.
  assert.equal(references.length, 2);
  const wrapper = callsIn(nativeModules[0], "grantWindowsWorkerFilesystemAccess");
  assert.ok(wrapper.includes("windowsGrantTurns"));
  assert.ok(wrapper.includes("grantWindowsWorkerFilesystemAccessInTurn"));
  const calls = callsIn(nativeModules[0], "grantWindowsWorkerFilesystemAccessTurnBody");
  assert.equal(calls.filter(name => name === "grantWindowsAcl").length, 1);
  for (const effect of ["getWindowsSandboxUserStatus", "grantWindowsAcl"]) {
    assert.ok(calls.indexOf("admitFilesystemPolicy") >= 0 && calls.indexOf("admitFilesystemPolicy") < calls.indexOf(effect), effect);
  }
  assert.ok(calls.includes("windowsRuntimeGrants"));
  assert.ok(!calls.includes("pinWindowsGrantTargets"));
  assert.ok(calls.indexOf("windowsRuntimeGrants") < calls.indexOf("assertWindowsGrantPins"));
  assert.ok(calls.indexOf("assertWindowsGrantPins") < calls.indexOf("grantWindowsAcl"));
  assert.ok(calls.indexOf("grantWindowsAcl") < calls.lastIndexOf("assertWindowsGrantPins"));
  const admission = callsIn(nativeModules[0], "admitFilesystemPolicy");
  assert.ok(admission.indexOf("expandWindowsGrantRequests") >= 0);
  assert.ok(admission.indexOf("expandWindowsGrantRequests") < admission.indexOf("pinWindowsGrantRequests"));
  assert.ok(admission.indexOf("pinWindowsGrantRequests") < admission.indexOf("assertWindowsMachineRootWriteGrants"));
});
// This inventory detects direct ownership drift, not argument flow or arbitrary aliases.
// Native-boundary behavior tests prove that the enumerated producers refuse unsafe writes.
for (const [module, producer, recipient] of producers) {
  test(`${producer} routes through ${recipient}`, () => {
    const calls = callsIn(module, producer);
    assert.ok(calls.includes(recipient));
    if (producer.startsWith("build")) assert.ok(calls.indexOf(recipient) < calls.indexOf("buildMandatorySandboxWritePolicy"));
  });
}
test("the plugin holder uses the admitted grant chain", () => {
  const calls = callsIn("plugins/isolation/out-of-process-plugin.ts", "createOutOfProcessPluginFactory");
  assert.equal(calls.filter(name => name === "spawnMxcPluginChild").length, 1);
});
test("container holders admit filesystem grants before ranking, leasing or native creation", () => {
  const policy = callsIn("permissions/confined-child.ts", "composeFilesystem");
  assertCallBefore(policy, "admitMxcExtensionFilesystem", "rankMxcFilesystem");
  const creation = callsIn("permissions/confined-child.ts", "spawnMxcConfinedChild");
  assertCallBefore(creation, "runWithSandboxWritePreflight", "composeFilesystem");
  assertCallBefore(creation, "composeFilesystem", "openMxcEgressLease");
  assertCallBefore(creation, "composeFilesystem", "spawnMxcExtensionProcess");
});
