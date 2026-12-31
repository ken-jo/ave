// Run after building the native helpers. Measure synchronous host work only.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { windowsPeImageDigest } from "../lib/windows-path-kind-image-digest.mjs";
import * as syncProcess from "../../src/shared/sync-process.js";

if (process.platform !== "win32") throw new Error("This benchmark requires Windows");
const resources = resolve("resources");
const binary = join(resources, "windows-path-kind", process.arch, "ave-path-kind.exe");
Object.assign(globalThis, {
  __AVE_WINDOWS_PATH_KIND_SHA256__: windowsPeImageDigest(readFileSync(binary)),
  __AVE_WINDOWS_PATH_FACTS_SHA256__: windowsPeImageDigest(readFileSync(join(resources, "windows-path-kind", process.arch, "ave_path_facts.dll"))),
});

let spawns = 0;
// Only one-shot --dacl children are observable here. Worker requests do not spawn a child.
let oneShotDaclHelperInvocations = 0;
let systemQueries = 0;
function counted<T extends typeof syncProcess.spawnProcessSync | typeof syncProcess.execProcessSync>(call: T): T {
  return new Proxy(call, {
    apply(target, receiver, args) {
      if (typeof args[0] === "string" && args[0].endsWith("\\ave-path-kind.exe")) {
        spawns++;
        if (args[1]?.[0] === "--dacl") oneShotDaclHelperInvocations++;
        if (args[1]?.[0] === "--system-directory") systemQueries++;
      }
      return Reflect.apply(target, receiver, args);
    },
  });
}
const instrumented = {
  spawnProcessSync: counted(syncProcess.spawnProcessSync), execProcessSync: counted(syncProcess.execProcessSync),
};
const { mock } = require("bun:test") as { mock: { module(name: string, factory: () => typeof instrumented): void } };
mock.module("../../src/shared/sync-process.js", () => instrumented);

function sample(run: () => void) {
  spawns = oneShotDaclHelperInvocations = systemQueries = 0;
  const start = performance.now();
  run();
  return { ms: performance.now() - start, spawns, oneShotDaclHelperInvocations, systemQueries };
}

function warm(run: () => void) {
  sample(run);
  const rows = Array.from({ length: 7 }, () => sample(run));
  function summarize(key: keyof typeof rows[number]) {
    const sorted = rows.map(row => row[key]).sort((a, b) => a - b);
    return { median: sorted[3], p90: sorted[6] };
  }
  return { ms: summarize("ms"), spawns: summarize("spawns"), oneShotDaclHelperInvocations: summarize("oneShotDaclHelperInvocations"), systemQueries: summarize("systemQueries"), rows };
}

const fixture = mkdtempSync(join(tmpdir(), "ave-bench-"));
const probeOnly = process.argv.includes("--dacl-only");
const home = probeOnly ? fixture : join(fixture, "home");
process.env.AVE_HOME = home;
try {
  const { configureHostResources } = await import("../../src/main/host-resources.js");
  configureHostResources({ resourcePath: resources, isPackaged: false });
  const { createAveHomeIfAbsent, ensureAveHomePrivate, setAveHomePrivacyAtBoot, assertAveHomeRootWritable } = await import("../../src/shared/ave-home.js");
  const { writeAveHomeAuthorityFile } = await import("../../src/shared/ave-home-authority.js");
  const { prepareWindowsNativeInvocation, assertWindowsNativeInvocationCurrent } = await import("../../src/permissions/windows-native-invocation.js");
  const { queryWindowsSystemDirectorySync, withWindowsPathKindHelper } = await import("../../src/main/windows-paths/path-kind-launcher.js");
  const { readWindowsDacls } = await import("../../src/shared/windows-path-facts.js");
  if (!probeOnly) {
    createAveHomeIfAbsent(home);
    const privacy = ensureAveHomePrivate(home);
    if (privacy.enforcement !== "win32-dacl" || !privacy.rootIdentity) throw new Error("Fixture home verification failed");
    setAveHomePrivacyAtBoot(privacy);
  }
  const probe = () => {
    if (!readWindowsDacls([home], { access: true })[0]?.exists) throw new Error("Fixture DACL unavailable");
  };

  // The IPC module requires the desktop host. Exercise the normal settings save's authority writer.
  const path = join(home, "config", "ave-settings.json");
  let enabled = false;
  const save = probeOnly ? probe : () => {
    enabled = !enabled;
    writeAveHomeAuthorityFile(path, JSON.stringify({ system: { hardwareAcceleration: enabled } }));
  };
  const firstWriteAfterFixtureSetup = sample(save);
  if (!firstWriteAfterFixtureSetup.oneShotDaclHelperInvocations) throw new Error("Expected a one-shot DACL helper invocation in this fixture");
  const settingsWrite = warm(save);

  // A literal native vector the shell grammar admits, followed by a root admission.
  const command = `${join(queryWindowsSystemDirectorySync(), "whoami.exe").replaceAll("\\", "/")} /user`;
  if (!systemQueries) throw new Error("System directory probe was not observed");
  const preSpawn = warm(() => {
    const proof = prepareWindowsNativeInvocation(command, home, "bash", []);
    if (!proof) throw new Error("Native command proof failed");
    assertWindowsNativeInvocationCurrent(proof, command, home, "bash");
    if (probeOnly) probe();
    else assertAveHomeRootWritable(home);
  });
  const pin = warm(() => withWindowsPathKindHelper(() => {}));
  console.log(JSON.stringify({ arch: process.arch, firstWriteAfterFixtureSetup, [probeOnly ? "daclOnly" : "settingsWrite"]: settingsWrite, preSpawn, pin }, null, process.argv.includes("--json") ? 0 : 2));
} finally {
  rmSync(fixture, { recursive: true, force: true });
}
