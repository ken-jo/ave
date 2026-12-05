import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  isArrowFunction, isAwaitExpression, isBinaryExpression, isBlock, isCallExpression, isElementAccessExpression, isFunctionDeclaration,
  isIdentifier, isIfStatement, isImportSpecifier, isPropertyAccessExpression, isStringLiteral, isThrowStatement, isTypeQueryNode,
  isVariableDeclaration, isVariableStatement, SyntaxKind,
} from "typescript/unstable/ast";
import { parseSourceTexts } from "../../scripts/lib/ts7-ast.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const texts = new Map();
const containerTexts = new Map();
const nativeModules = [];
const configModules = [];
const CONFINED_CHILD = "permissions/confined-child.ts";
const NATIVE_MODULE = "src/permissions/mxc-extension-process.ts";
const CONTAINER_ENTRIES = {
  spawnMxcExtensionProcess: [[`src/${CONFINED_CHILD}`, "spawnMxcConfinedChild"]],
  spawnMxcExtensionProcessForDiagnostics: [
    ["tools/mxc-probes/packaged-main.ts", "run"],
    ["tools/mxc-probes/packaged-release-gate-main.ts", "overlapAttempt"],
    ["tools/mxc-probes/packaged-release-gate-main.ts", "runReleaseGateHolders"],
    ["tools/mxc-probes/packaged-release-gate-main.ts", "runExecutableSubstitution"],
  ],
};
const NATIVE_REFERENCE = /\b(?:spawnMxcExtensionProcess|spawnMxcExtensionProcessForDiagnostics|_spawnMxcExtensionProcessForTest)\b/u;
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
const tracked = execFileSync("git", ["ls-files", "-z", "src", "tools", "scripts"], { cwd: ROOT, encoding: "utf8" });
for (const file of tracked.split("\0")) {
  if (/\/(?:__tests__|__probes__)\//u.test(file) || !/\.[cm]?[jt]sx?$/u.test(file) || /\.test\.[cm]?[jt]sx?$/u.test(file)) continue;
  const text = readFileSync(join(ROOT, file), "utf8");
  if (NATIVE_REFERENCE.test(text)) containerTexts.set(file, text);
  if (!file.startsWith("src/") || !/\.tsx?$/u.test(file)) continue;
  const module = file.slice("src/".length);
  if (text.includes("grantWindowsAcl")) nativeModules.push(module);
  if (text.includes("SandboxManager.updateConfig")) configModules.push(module);
  if (text.includes("grantWindowsAcl") || producers.some(([source]) => source === module)) texts.set(module, text);
}
const sources = parseSourceTexts(texts);
assert.equal(sources.size, texts.size, "Every boundary source must parse");
function descendants(node) {
  const nodes = [];
  const visit = child => { nodes.push(child); child.forEachChild(visit); };
  visit(node);
  return nodes;
}
function implementation(source, name) {
  // The implementation, not an overload signature: only it has a body.
  const declaration = descendants(source).find(node =>
    ((isFunctionDeclaration(node) && node.body !== undefined) || (isVariableDeclaration(node) && node.initializer !== undefined))
    && node.name?.text === name);
  assert.ok(declaration, `Missing implementation of ${name}`);
  return declaration;
}

function callName(call) {
  const expression = call.expression;
  if (isIdentifier(expression)) return expression.text;
  if (isPropertyAccessExpression(expression)) return expression.name.text;
  if (isElementAccessExpression(expression) && isStringLiteral(expression.argumentExpression)) return expression.argumentExpression.text;
}

function callsIn(module, name) {
  return descendants(implementation(sources.get(module), name)).filter(isCallExpression).map(callName);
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
test("native container creation is limited to the inventoried call sites", () => {
  const containerSources = parseSourceTexts(containerTexts);
  assert.equal(containerSources.size, containerTexts.size, "Every native container source must parse");
  for (const [name, sites] of Object.entries(CONTAINER_ENTRIES)) {
    const modules = new Set(sites.map(([module]) => module));
    const calls = [];
    for (const [module, source] of containerSources) {
      const nodes = descendants(source);
      const references = nodes.filter(node => (isIdentifier(node) || isStringLiteral(node)) && node.text === name
        && !(node.parent && isTypeQueryNode(node.parent) && node.parent.exprName === node));
      const permitted = new Set();
      if (module === NATIVE_MODULE) permitted.add(implementation(source, name).name);
      if (modules.has(module)) {
        const imports = nodes.filter(node => isImportSpecifier(node) && node.propertyName === undefined && node.name.text === name);
        assert.equal(imports.length, 1, `${module}: expected one direct import of ${name}`);
        permitted.add(imports[0].name);
      }
      for (const [file, producer] of sites) {
        if (file !== module) continue;
        const body = implementation(source, producer);
        const matches = descendants(body).filter(node => isCallExpression(node) && callName(node) === name);
        assert.equal(matches.length, 1, `${module}: ${producer} must call ${name} exactly once`);
        permitted.add(matches[0].expression);
        calls.push([module, producer]);
      }
      assert.equal(references.length, permitted.size, `${module}: unexpected reference count for ${name}`);
      for (const reference of references) assert.ok(permitted.has(reference), `${module}: unexpected reference to ${name}`);
    }
    assert.deepEqual(calls.sort(), [...sites].sort(), `${name}: authorized call sites`);
  }
  const testSeam = "_spawnMxcExtensionProcessForTest";
  for (const [module, source] of containerSources) {
    const references = descendants(source).filter(node => (isIdentifier(node) || isStringLiteral(node)) && node.text === testSeam);
    assert.deepEqual(references, module === NATIVE_MODULE ? [implementation(source, testSeam).name] : [],
      `${module}: unexpected reference to ${testSeam}`);
  }
});

function directCall(node, name) {
  assert.ok(node && isCallExpression(node) && !node.questionDotToken && !node.expression.questionDotToken
    && callName(node) === name, `Expected a direct ${name} call`);
  return node;
}

function initializer(statement, name) {
  assert.ok(statement && isVariableStatement(statement), `Expected a declaration of ${name}`);
  const [declaration] = statement.declarationList.declarations;
  assert.equal(statement.declarationList.declarations.length, 1, `Expected only the declaration of ${name}`);
  assert.equal(declaration.name.text, name);
  return declaration.initializer;
}

function variableStatement(block, name) {
  return block.statements.find(statement => isVariableStatement(statement)
    && statement.declarationList.declarations.some(declaration => declaration.name.text === name));
}

function arrowBody(node) {
  assert.ok(node && isArrowFunction(node), "Expected an inline admission callback");
  return node.body;
}

function assertEffectsFollow(scope, block, admission, effects) {
  const afterAdmission = new Set();
  // A completed, unconditional statement dominates later siblings and their inline callbacks.
  // Function declarations can be invoked before their textual location, so do not credit them.
  function visit(node) {
    if (isFunctionDeclaration(node)) return;
    afterAdmission.add(node);
    node.forEachChild(visit);
  }
  const index = block.statements.indexOf(admission);
  assert.ok(index >= 0, "Admission must be an unconditional statement in its block");
  for (const statement of block.statements.slice(index + 1)) visit(statement);
  const nodes = descendants(scope);
  const calls = nodes.filter(isCallExpression);
  for (const effect of effects) {
    const matches = calls.filter(call => callName(call) === effect);
    assert.ok(matches.length > 0, `Missing ${effect}`);
    for (const call of matches) assert.ok(afterAdmission.has(call), `${effect} can run before filesystem admission`);
    const references = nodes.filter(node => (isIdentifier(node) || isStringLiteral(node)) && node.text === effect);
    assert.equal(references.length, matches.length, `${effect} must be called directly`);
  }
}

function assertPlatformArm(condition, left, right) {
  assert.ok(isBinaryExpression(condition) && condition.operatorToken.kind === SyntaxKind.AmpersandAmpersandToken);
  for (const [check, name] of [[condition.left, left], [condition.right, right]]) {
    assert.ok(isBinaryExpression(check) && check.operatorToken.kind === SyntaxKind.ExclamationEqualsEqualsToken
      && isIdentifier(check.left) && check.left.text === name && isIdentifier(check.right) && check.right.text === "undefined",
    `Expected the platform policy guard for ${name}`);
  }
}

function assertContainerAdmission(source) {
  const holder = implementation(source, "spawnMxcConfinedChild").body;
  const compose = initializer(variableStatement(holder, "composeFilesystem"), "composeFilesystem");
  const policy = arrowBody(directCall(arrowBody(compose), "withLocalityDecision").arguments[0]);
  assert.ok(isBlock(policy));
  // The two platform-specific arms compose their own policies. The final arm ranks the Windows admission.
  const branchIndex = policy.statements.findIndex(isIfStatement);
  assert.ok(branchIndex >= 0 && policy.statements.slice(0, branchIndex).every(statement => isVariableStatement(statement)
    && statement.declarationList.declarations.every(declaration => declaration.initializer === undefined)),
    "Filesystem composition must enter the platform branches before any other work");
  const platform = policy.statements[branchIndex];
  assert.ok(platform?.elseStatement && isIfStatement(platform.elseStatement));
  assertPlatformArm(platform.expression, "seatbeltFloors", "labels");
  assertPlatformArm(platform.elseStatement.expression, "linuxRows", "linuxAdmission");
  const windows = platform.elseStatement.elseStatement;
  assert.ok(windows && isBlock(windows));
  const [bootstrapGuard, admit] = windows.statements;
  assert.ok(bootstrapGuard && isIfStatement(bootstrapGuard) && !bootstrapGuard.elseStatement
    && isThrowStatement(bootstrapGuard.thenStatement), "Expected the bootstrap refusal before Windows filesystem admission");
  const guard = bootstrapGuard.expression;
  assert.ok(isBinaryExpression(guard) && guard.operatorToken.kind === SyntaxKind.EqualsEqualsEqualsToken
    && isIdentifier(guard.left) && guard.left.text === "bootstrap"
    && isIdentifier(guard.right) && guard.right.text === "undefined");
  directCall(initializer(admit, "windows"), "admitMxcExtensionFilesystem");
  assertEffectsFollow(holder, windows, admit, ["rankMxcFilesystem"]);

  const preflight = variableStatement(holder, "prepared");
  const awaited = initializer(preflight, "prepared");
  assert.ok(awaited && isAwaitExpression(awaited), "Filesystem preflight must complete before releasing control");
  const prepare = directCall(awaited.expression, "runWithSandboxWritePreflight");
  const boundary = directCall(arrowBody(prepare.arguments[1]), "run");
  assert.ok(isPropertyAccessExpression(boundary.expression) && boundary.expression.expression.text === "boundary");
  directCall(arrowBody(boundary.arguments[0]), "composeFilesystem");
  assertEffectsFollow(holder, holder, preflight,
    ["openEgressInvocation", "openMxcEgressLease", "openMxcEgressSocketLease", "spawnMxcExtensionProcess"]);
}

test("container holders admit filesystem grants on every path to ranking, leasing and native creation", () => {
  assertContainerAdmission(sources.get(CONFINED_CHILD));
});

test("the admission check rejects an alternate creation branch", () => {
  const fixture = `async function spawnMxcConfinedChild(bypass: boolean) {
    const composeFilesystem = () => withLocalityDecision(() => {
      if (seatbeltFloors !== undefined && labels !== undefined) return composeMacPolicy();
      else if (linuxRows !== undefined && linuxAdmission !== undefined) return composeLinuxPolicy();
      else {
        if (bootstrap === undefined) throw new Error("Missing bootstrap");
        const windows = admitMxcExtensionFilesystem();
        return rankMxcFilesystem(windows.model);
      }
    });
    const prepared = await runWithSandboxWritePreflight(signal, () => boundary.run(() => composeFilesystem()));
    openEgressInvocation();
    if (linux) await openMxcEgressSocketLease();
    else await openMxcEgressLease();
    return spawnMxcExtensionProcess(prepared);
  }`;
  // The bypass's native call appears after the admitted call in source order.
  const alternate = fixture.replace("const prepared", "if (bypass) return createWithoutAdmission();\n    const prepared")
    .replace("return spawnMxcExtensionProcess(prepared);", `return spawnMxcExtensionProcess(prepared);
    function createWithoutAdmission() { return spawnMxcExtensionProcess(); }`);
  const fixtures = parseSourceTexts(new Map([["admitted.ts", fixture], ["alternate-creation.ts", alternate]]));
  assert.equal(fixtures.size, 2);
  assertContainerAdmission(fixtures.get("admitted.ts"));
  assert.throws(() => assertContainerAdmission(fixtures.get("alternate-creation.ts")),
    /spawnMxcExtensionProcess can run before filesystem admission/u);
});
