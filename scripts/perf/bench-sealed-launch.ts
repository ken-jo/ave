// Run on an arm64 development host with the native resources built. No app or window is opened.
import AdmZip from "adm-zip";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

if (process.versions.bun) {
  const run = spawnSync("node", ["--import", "tsx", fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: "inherit" });
  if (run.error) throw run.error;
  process.exit(run.status ?? 1);
}
assert.equal(process.platform, "darwin");
assert.equal(process.arch, "arm64");
const runs = process.argv.includes("--five") ? 5 : 7;
const mib = 1024 * 1024;
const scratch = resolve(".tmp-lane");
mkdirSync(scratch, { recursive: true });
const base = mkdtempSync(join(scratch, "sealed-"));
const home = join(base, "home");
process.env.AVE_HOME = home;
process.env.AVE_TEST_SANDBOX_BASE = base;

function summary(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  return { median: sorted[Math.floor(runs / 2)], p90: sorted[Math.ceil(runs * 0.9) - 1] };
}

async function benchmark() {
  mkdirSync(join(home, "runtime"), { recursive: true, mode: 0o700 });
  const { configureHostResources } = await import("../../src/main/host-resources.js");
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
  const { pluginDependencyStore } = await import("../../src/plugins/dependencies/host.js");
  const { selectDependencyArtifact } = await import("../../src/plugins/dependencies/declaration.js");
  const { resolveDependencyCommand } = await import("../../src/permissions/sealed-dependency-worker.js");
  const { newHolderLabels } = await import("../../src/permissions/holder-label-sweep.js");
  const { buildSeatbeltHolderLaunch, SANDBOX_EXEC, seatbeltHolderLaunchDigest } = await import("../../src/permissions/seatbelt-holder-launch.js");
  const { spawnGatedManagedProcess } = await import("../../src/main/managed-child-processes.js");
  const store = pluginDependencyStore();
  // Time the actual tree walk, including streaming SHA-256, separately from launch and metadata checks.
  const walks: number[] = [];
  const method = "digestOnDisk";
  const digest = store[method].bind(store);
  store[method] = async (...args) => {
    const start = performance.now();
    const result = await digest(...args);
    walks.push(performance.now() - start);
    return result;
  };
  const results = [];
  const probe = join(base, "probe");
  const padding = join(base, "padding");
  writeFileSync(padding, Buffer.alloc(80 * mib, 42));
  for (const archive of ["file", "zip"] as const) {
    const section = archive === "file" ? ["-Xlinker", "-sectcreate", "-Xlinker", "__TEXT", "-Xlinker", "__payload", "-Xlinker", padding] : [];
    execFileSync("/usr/bin/cc", ["-Os", "-x", "c", "-", ...section, "-o", probe], { input: "int main(void) { return 0; }" });
    const image = readFileSync(probe);
    const zip = new AdmZip();
    let payloadBytes = image.length;
    if (archive === "zip") {
      zip.addFile("bin/probe", image);
      const data = Buffer.alloc(10 * mib);
      let seed = 42;
      for (let i = 0; i < data.length; i += 4) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        data.writeUInt32LE(seed, i);
      }
      for (let i = 0; i < 15; i++) zip.addFile(`share/data-${i}`, data);
      payloadBytes += 15 * data.length;
    }
    const bytes = archive === "file" ? image : zip.toBuffer();
    const artifact = { archive, url: "https://example.org/probe", size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"), executables: { probe: "bin/probe" } };
    const declaration = { id: "tool", sourceUrl: artifact.url, license: "MIT", artifacts: { "darwin-arm64": artifact } };
    const manifest = { requires: { minAppVersion: "0.17.0" }, runtimeDependencies: [declaration] };
    const selection = selectDependencyArtifact(declaration, "darwin-arm64");
    assert.equal(selection.kind, "artifact");
    const record = await store.seal(archive, selection.selected, async () => bytes);
    await store.commit(archive, [record]);
    const samples = [];
    for (let i = 0; i <= runs; i++) {
      walks.length = 0;
      const start = performance.now();
      const binding = await resolveDependencyCommand(archive, manifest, { dependency: "tool", executable: "probe" });
      assert("verifyBeforeLaunch" in binding);
      const launch = await buildSeatbeltHolderLaunch({ command: binding.pin.image, args: [], cwd: base, env: { HOME: base, PATH: "/usr/bin:/bin" },
        readRoots: [binding.pin.root], writeRoots: [], network: "offline", labels: newHolderLabels() }, { rules: [], own: [] });
      const beforeGate = walks.length;
      let closed!: Promise<unknown[]>;
      await spawnGatedManagedProcess(SANDBOX_EXEC, launch.argv, { cwd: base, env: launch.env, stdio: ["ignore", "ignore", "inherit", "ignore", "pipe"] }, {
        label: "sealed-probe",
        onSpawn(child) {
          closed = once(child, "close");
          const ready = child.stdio[4];
          if (ready && "resume" in ready) ready.resume();
        },
        verifyBeforeLaunch: binding.verifyBeforeLaunch,
        assertStillValid: () => assert.equal(seatbeltHolderLaunchDigest(launch), launch.digest),
      });
      assert.deepEqual(await closed, [0, null]);
      const totalMs = performance.now() - start;
      assert.equal(walks.length - beforeGate, 1);
      if (i > 0) samples.push({ gateHashMs: walks[beforeGate], allHashMs: walks.reduce((a, b) => a + b, 0), totalMs, walks: walks.length });
    }
    results.push({ archive, payloadBytes, samples, gateHashMs: summary(samples.map(s => s.gateHashMs)),
      allHashMs: summary(samples.map(s => s.allHashMs)), totalMs: summary(samples.map(s => s.totalMs)) });
  }
  return { runs, warmups: 1, results };
}

try {
  console.log(JSON.stringify(await benchmark(), null, process.argv.includes("--json") ? 0 : 2));
} finally {
  rmSync(base, { recursive: true, force: true });
}
