// Manual crash test. Only direct children started below can be terminated.
// Keep the host in a separate Electron process so process loss also drops
// its SQLite reader, lock files and pending work without a normal shutdown.
import { strict as assert } from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { windowsPeImageDigest } from "./windows-path-kind-image-digest.mjs";

const points = ["session-marker-v1", "session-delete-v1"] as const;
const entry = fileURLToPath(import.meta.url);
const id = "55dbb0d8-97a3-11ed-a8fc-0242ac120002";
const other = "65dbb0d8-97a3-11ed-a8fc-0242ac120003";
const row = (content: string) => ({ role: "user", content });
const bytes = (content: string) => Buffer.from(`${JSON.stringify(row(content))}\n`);

function checkFiles(home: string, deleted: boolean, marked: boolean) {
  const sessions = join(home, "sessions");
  const marker = join(sessions, `.${id}.deleted`);
  const transcript = join(sessions, `${id}.jsonl`);
  assert.equal(existsSync(marker), marked);
  if (marked) assert.equal(readFileSync(marker, "utf8"), "true\n");
  assert.equal(existsSync(transcript), !deleted);
  if (!deleted) assert.deepEqual(readFileSync(transcript), bytes("original"));
  assert.deepEqual(readFileSync(join(sessions, `${other}.jsonl`)), bytes("survivor"));
}

async function host() {
  const [, , image, point, stage] = process.argv;
  assert(points.some(item => item === point));
  assert(process.send && process.versions.electron);
  process.once("disconnect", () => process.exit(1));
  const resources = resolve("resources");
  const helper = join(resources, "windows-path-kind", process.arch);
  Object.assign(globalThis, {
    __AVE_WINDOWS_PATH_KIND_SHA256__: windowsPeImageDigest(readFileSync(join(helper, "ave-path-kind.exe"))),
    __AVE_WINDOWS_PATH_FACTS_SHA256__: windowsPeImageDigest(readFileSync(join(helper, "ave_path_facts.dll"))),
    __AVE_WINDOWS_QUERY_CORE__: {
      relativePath: relative(process.cwd(), image), sha256: createHash("sha256").update(readFileSync(image)).digest("hex"),
    },
  });
  const { getRuntimePaths } = await import("../../src/main/runtime-paths.js");
  const { configureHostResources } = await import("../../src/main/host-resources.js");
  configureHostResources({ resourcePath: resources, isPackaged: false });
  getRuntimePaths().mainDir = resolve("dist/src/main");
  const { configureWindowsQueryCore, windowsQueryCore } = await import("../../src/main/windows-paths/query-core.js");
  const { aveHome, ensureAveHomePrivate, setAveHomePrivacyAtBoot } = await import("../../src/shared/ave-home.js");
  const { acquireHostInstanceLock } = await import("../../src/main/host-instance-lock.js");
  const { WindowsSessionRepository } = await import("../../src/memory/session-repository-win32.js");
  const home = aveHome();
  assert.equal(home, join(dirname(image), point, "home"));
  configureWindowsQueryCore(aveHome);
  const owner = windowsQueryCore();
  assert(owner);
  const privacy = ensureAveHomePrivate(home);
  assert.equal(privacy.enforcement, "win32-dacl");
  setAveHomePrivacyAtBoot(privacy);
  if (stage === "create") {
    process.send("ready");
    const [start] = await once(process, "message");
    assert.equal(start, "start");
  }
  await acquireHostInstanceLock();
  assert(owner.ownsProfile);
  const repo = new WindowsSessionRepository({ aveDir: home, getSearchIndexPolicy: () => "enabled" });
  const deleted = point === "session-delete-v1";
  if (stage === "create") {
    await repo.saveSession(id, [row("original")]);
    await repo.saveSession(other, [row("survivor")]);
    await repo.searchIndexIdle();
    checkFiles(home, false, false);
    // Pause after the actual commit receipt but before repository cleanup.
    const publish = owner.replaceConfiguration.bind(owner);
    owner.replaceConfiguration = async (...args) => {
      const result = await publish(...args);
      if (args[0].startsWith(`${point}\n`)) {
        assert.equal(result, "C");
        assert(owner.ownsProfile);
        checkFiles(home, deleted, true);
        process.send?.("committed");
        await new Promise<never>(() => {});
      }
      return result;
    };
    await repo.deleteSession(id);
    throw new Error("Missing deletion commit");
  }
  assert.equal(stage, "recover");
  checkFiles(home, deleted, true);
  assert.equal(await repo.recoverSessionDeletion(id), deleted);
  assert.equal(repo.wasSessionDeleted(id), deleted);
  checkFiles(home, deleted, deleted);
  await repo.pruneSessionDeletionMarkers(new Set(), id);
  await repo.searchIndexIdle();
  checkFiles(home, deleted, false);
  await owner.shutdown();
  process.exit(0);
}

if (process.argv[1] === entry) {
  void host().catch(() => process.exit(1));
}

export async function checkSessionRecovery(image: string, pids: () => Promise<number[]>, drained: () => Promise<void>) {
  const electron: string = createRequire(import.meta.url)("electron");
  const checked: string[] = [];
  for (const point of points) {
    const home = join(dirname(image), point, "home");
    await mkdir(dirname(home));
    const children = new Set<ChildProcess>();
    const track = (child: ChildProcess) => {
      children.add(child);
      const closed = once(child, "exit").finally(() => children.delete(child));
      // A spawn failure can precede the first expected IPC event.
      void closed.catch(() => {});
      return { child, closed };
    };
    function launch(stage: string) {
      return track(spawn(electron, ["--import", "tsx", entry, image, point, stage], {
        windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
        env: { ...process.env, AVE_HOME: home, AVE_NATIVE_WINDOWS_QUERIES: "shared", ELECTRON_RUN_AS_NODE: "1", TSX_DISABLE_CACHE: "1" },
      }));
    }
    const watchdog = setTimeout(() => {
      for (const child of children) child.kill();
    }, 90_000);
    let step = "host-start";
    try {
      const app = launch("create");
      const message = async (expected: string) => {
        const [value] = await Promise.race([once(app.child, "message"), app.closed]);
        assert.equal(value, expected);
      };
      await message("ready");
      // Start after the imports, inside the service's idle interval.
      step = "deletion-commit";
      const service = track(spawn(image, ["--session-host"], { stdio: "ignore", windowsHide: true }));
      await once(service.child, "spawn");
      await delay(50);
      const committed = message("committed");
      app.child.send("start");
      await committed;
      step = "verify-service";
      const live = await pids();
      assert.equal(live.length, 2);
      assert(service.child.pid && live.includes(service.child.pid));
      step = "stop-and-check";
      assert(service.child.kill());
      assert(app.child.kill());
      await Promise.all([service.closed, app.closed]);
      await drained();
      checkFiles(home, point === "session-delete-v1", true);
      step = "restart-and-recover";
      const [code] = await launch("recover").closed;
      assert.equal(code, 0);
      step = "verify-recovered";
      await drained();
      checkFiles(home, point === "session-delete-v1", false);
      checked.push(point);
    } catch (error) {
      console.error(JSON.stringify({ point, step, passed: false }));
      throw error;
    } finally {
      clearTimeout(watchdog);
      for (const child of children) child.kill();
    }
  }
  return { checked, unchangedSurvivors: checked.length, residual: 0 };
}
