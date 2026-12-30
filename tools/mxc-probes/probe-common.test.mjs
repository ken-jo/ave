import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  captureChild, loadBudgets, parseOptions, PROBE_NAMES, safeEnvironment, spawnWithoutTelemetry,
  stageKernelObjectsProbeExecutable, windowsQuote,
} from "./probe-common.mjs";
import { windowsMxcKernelObjectsProbePath } from "../../scripts/lib/windows-path-kind-build.mjs";

test("native spawn receives one argument and cannot opt into telemetry", async () => {
  const calls = [];
  const sdk = { spawn(...args) { calls.push(args); return "handle"; } };
  const request = { command: "probe" };
  assert.equal(await spawnWithoutTelemetry(sdk, request), "handle");
  assert.deepEqual(calls, [[request]]);
  await assert.rejects(spawnWithoutTelemetry(sdk, request, { telemetry: undefined }), /omitted/);
  await assert.rejects(spawnWithoutTelemetry(sdk, { telemetry: undefined }), /omitted/);
  assert.equal(calls.length, 1);
});

test("standalone budgets come from the shared policy", async () => {
  const budgets = await loadBudgets();
  assert.ok(budgets.windowsAclHostStartupMs >= budgets.mxcRequestTransportMs);
  assert.ok(budgets.pluginRetirementDrainMs > budgets.processGroupPollMs);
});

test("child environment contains no inherited SDK override, auth token or default home", () => {
  const env = safeEnvironment("probe-temp");
  assert.equal(env.USERPROFILE, "probe-temp");
  assert.equal(env.LOCALAPPDATA, "probe-temp");
  assert.equal(env.ELECTRON_RUN_AS_NODE, "1");
  assert.ok(!Object.hasOwn(env, "MXC_FFI_DIR"));
  assert.ok(!Object.hasOwn(env, "OPENAI_API_KEY"));
  assert.ok(!Object.hasOwn(env, "SystemRoot"));
  assert.ok(Object.keys(env).filter((key) => key.toLowerCase() === "systemroot").length <= 1);
});

test("command quoting preserves trailing separators and embedded quotes", () => {
  assert.equal(windowsQuote('C:\\probe dir\\'), '"C:\\probe dir\\\\"');
  assert.equal(windowsQuote('a"b'), '"a\\"b"');
  assert.throws(() => windowsQuote("line\nline"), /Invalid/);
});

test("supervisor crash capture retains status instead of parsing it as success", async () => {
  const { mxcRequestTransportMs } = await loadBudgets();
  const result = await captureChild(spawn(process.execPath, ["-e", "process.stderr.write('native-load-failed'); process.exit(7)"], {
    stdio: ["ignore", "pipe", "pipe"],
  }), mxcRequestTransportMs);
  assert.equal(result.code, 7);
  assert.equal(result.stderr, "native-load-failed");
  assert.equal(result.timedOut, false);
});

test("each entry point reports exactly one unavailable JSON verdict off Windows", { skip: process.platform === "win32" }, async () => {
  const { mxcRequestTransportMs } = await loadBudgets();
  for (const name of PROBE_NAMES) {
    const child = spawn(process.execPath, [new URL(`./${name}.mjs`, import.meta.url).pathname], { stdio: ["ignore", "pipe", "pipe"] });
    const result = await captureChild(child, mxcRequestTransportMs);
    assert.equal(result.code, 2);
    assert.equal(result.stdout.trim().split("\n").length, 1);
    assert.equal(JSON.parse(result.stdout).verdict, "unavailable");
    assert.equal(result.stderr, "");
  }
});


test("path options reject implicit paths, duplicates and a shell outside its declared root", () => {
  const root = process.platform === "win32" ? "C:\\probe" : "/probe";
  const runtime = root + "/node.exe";
  assert.throws(() => parseOptions(["--sdk-root", "relative", "--runtime", runtime]), /absolute/);
  assert.throws(() => parseOptions(["--sdk-root", root, "--runtime", runtime, "--runtime", runtime]), /unique/);
  assert.throws(() => parseOptions(["--sdk-root", root, "--runtime", runtime,
    "--git-root", root + "/git", "--git-bash", root + "/git-other/bash.exe"]), /within/);
});

test("capture retains a late pipe error after a valid receipt and exit zero", async () => {
  const { mxcRequestTransportMs } = await loadBudgets();
  const stdout = new EventEmitter(), stderr = new EventEmitter();
  const child = Object.assign(new EventEmitter(), { stdout, stderr });
  const done = captureChild(child, mxcRequestTransportMs);
  stdout.emit("data", '{"verdict":"measured"}\n');
  child.emit("exit", 0, null);
  stderr.emit("error", new Error("pipe failed"));
  stdout.emit("end"); stdout.emit("close"); stderr.emit("close");
  child.emit("close", 0, null);
  const result = await done;
  assert.equal(result.transportClean, false);
  assert.equal(result.transportError, "stderr: pipe failed");
  assert.equal(result.stdout, '{"verdict":"measured"}\n');
});

test("capture rejects a child error with an empty message even with a matching exit", async () => {
  const child = new EventEmitter();
  const rejected = assert.rejects(captureChild(child, 500), /child: process error/);
  child.emit("exit", 0, null);
  child.emit("error", new Error());
  child.emit("close", 0, null);
  await rejected;
});

test("a stalled child is bounded and cannot be reported as completed", async () => {
  const { processGroupPollMs } = await loadBudgets();
  const result = await captureChild(spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: ["ignore", "pipe", "pipe"],
  }), processGroupPollMs);
  assert.equal(result.timedOut, true);
});

test("kernel-objects probe staging fails closed when the receipt or binary is missing", async (t) => {
  const emptyRoot = mkdtempSync(join(tmpdir(), "ave-mxc-probe-missing-"));
  const stageDir = mkdtempSync(join(tmpdir(), "ave-mxc-probe-stage-"));
  t.after(() => {
    rmSync(emptyRoot, { recursive: true, force: true });
    rmSync(stageDir, { recursive: true, force: true });
  });
  await assert.rejects(
    stageKernelObjectsProbeExecutable(stageDir, { root: emptyRoot, arch: "x64", expectedReceiptSha256: undefined }),
    /Build the fixture first with: bun run build:windows-path-kind --fixture/u,
  );
  assert.equal(existsSync(join(stageDir, "ave-mxc-kernel-objects-probe.exe")), false);
});

test("kernel-objects probe staging verifies the built receipt, writes exclusively, and rejects tampering", { skip: process.platform !== "win32" }, async (t) => {
  const stageDir = mkdtempSync(join(tmpdir(), "ave-mxc-probe-stage-"));
  t.after(() => rmSync(stageDir, { recursive: true, force: true }));
  const staged = await stageKernelObjectsProbeExecutable(stageDir, { arch: process.arch, expectedReceiptSha256: undefined });
  assert.equal(staged.executable, join(stageDir, "ave-mxc-kernel-objects-probe.exe"));
  const stagedHash = createHash("sha256").update(readFileSync(staged.executable)).digest("hex");
  assert.equal(stagedHash, staged.sha256);

  // Exclusive create refuses an existing destination file.
  await assert.rejects(
    stageKernelObjectsProbeExecutable(stageDir, { arch: process.arch, expectedReceiptSha256: undefined }),
    { code: "EEXIST" },
  );

  // Tampering with the probe binary fails closed before staging.
  const tamperedRoot = mkdtempSync(join(tmpdir(), "ave-mxc-probe-tamper-"));
  const tamperedStage = mkdtempSync(join(tmpdir(), "ave-mxc-probe-tamper-stage-"));
  t.after(() => {
    rmSync(tamperedRoot, { recursive: true, force: true });
    rmSync(tamperedStage, { recursive: true, force: true });
  });
  const probeRel = windowsMxcKernelObjectsProbePath(process.arch);
  for (const rel of [
    "native/windows-path-kind/Cargo.toml",
    "native/windows-path-kind/Cargo.lock",
    "native/windows-path-kind/src",
    "rust-toolchain.toml",
    "scripts/build-windows-path-kind.mjs",
    "scripts/lib/windows-path-kind-build.mjs",
    `resources/windows-path-kind/${process.arch}/ave-path-kind.exe`,
    `resources/windows-path-kind/${process.arch}/ave-owner-claim.exe`,
    `resources/windows-path-kind/${process.arch}/ave_path_facts.dll`,
    `resources/windows-path-kind/${process.arch}/ave-native-test-fixture.exe`,
    `resources/windows-path-kind/${process.arch}/ave-argv-echo-fixture.exe`,
    `resources/windows-path-kind/${process.arch}/ave-path-kind.exe.build.json`,
  ]) {
    const dest = join(tamperedRoot, rel);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(rel, dest, { recursive: true });
  }
  const tamperedBin = join(tamperedRoot, probeRel);
  mkdirSync(dirname(tamperedBin), { recursive: true });
  writeFileSync(tamperedBin, Buffer.concat([readFileSync(probeRel), Buffer.from("tampered")]));
  await assert.rejects(
    stageKernelObjectsProbeExecutable(tamperedStage, { root: tamperedRoot, arch: process.arch, expectedReceiptSha256: undefined }),
    /build inputs or binary changed|does not match/u,
  );
  assert.equal(existsSync(join(tamperedStage, "ave-mxc-kernel-objects-probe.exe")), false);
});
