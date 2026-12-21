import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { macKeychainArgs, readMacAppSignatureInfo } from "./lib/macos-keychain-args.mjs";
import { readProductionLogsSince } from "./lib/packaged-smoke-readiness.mjs";
import { requireOfficialFeedConfig, requireUpdaterOffer, startFeedTunnel, updaterObservation } from "./lib/published-updater-observation.mjs";
import { verifyRehearsalAppVersion } from "./lib/release-rehearsal-smoke.mjs";
import { runPackagedAppOnce } from "./smoke-packaged-app.mjs";
import { prepareElectronLaunchEnv } from "./lib/electron-launch-options.mjs";
import { appendFailure, failureDetails } from "./published-release-summary.mjs";

const EVIDENCE = "published-evidence";
const OBSERVATION_MS = 45_000;

function run(command, args, options = {}) {
  return new Promise((done, reject) => {
    const child = spawn(command, args, { stdio: "inherit", timeout: 360_000, ...options });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) done();
      else reject(new Error(`${command} failed (${code ?? signal})`));
    });
  });
}

async function observeUnix(target, file, version, directory, env, cleanups, state) {
  const userData = join(directory, "user-data");
  await mkdir(userData);
  await writeFile(join(userData, "ave-settings.json"), JSON.stringify({
    updates: { autoCheckEnabled: true }, telemetry: { enabled: false },
  }));
  env.AVE_USER_DATA_DIR = userData;
  let executable = file;
  let macSignatureInfo = "";
  if (target === "mac") {
    const mount = join(directory, "mount");
    const app = join(directory, "Ave.app");
    await mkdir(mount);
    await run("hdiutil", ["attach", "-readonly", "-nobrowse", "-mountpoint", mount, file]);
    cleanups.push(() => run("hdiutil", ["detach", mount]));
    await run("ditto", [join(mount, "Ave.app"), app]);
    await verifyRehearsalAppVersion(join(app, "Contents", "Resources", "app.asar"), version);
    await run(process.execPath, ["scripts/verify-macos-package-arch.mjs", app, "--skip-code-sign", "--package-contract", version]);
    state.feedConfig = await readFile(join(app, "Contents", "Resources", "app-update.yml"), "utf8");
    macSignatureInfo = readMacAppSignatureInfo(app);
    console.log(`Prior app keychain mode: ${macKeychainArgs(macSignatureInfo).length === 0 ? "real" : "mock"}`);
    executable = join(app, "Contents", "MacOS", "Ave");
  } else {
    assert.equal(process.arch, "x64");
    await chmod(file, 0o700);
    await run(file, ["--appimage-extract", "resources/app.asar"], { cwd: directory, env });
    await run(file, ["--appimage-extract", "resources/app-update.yml"], { cwd: directory, env });
    await verifyRehearsalAppVersion(join(directory, "squashfs-root", "resources", "app.asar"), version);
    state.feedConfig = await readFile(join(directory, "squashfs-root", "resources", "app-update.yml"), "utf8");
    env.APPIMAGE_EXTRACT_AND_RUN = "1";
  }
  await runPackagedAppOnce(executable, OBSERVATION_MS, env, "prior published client", macSignatureInfo, target === "linux");
}

async function main() {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
  const target = process.argv[2];
  assert.equal({ mac: "darwin", linux: "linux", win: "win32" }[target], process.platform);
  const manifest = JSON.parse(await readFile(`${EVIDENCE}/manifest.json`, "utf8"));
  const platform = manifest.platforms[target];
  const upstream = new URL(`${manifest.feedUrl}/${platform.feed}`);
  assert.equal(upstream.protocol, "https:");
  assert.equal(upstream.port, "");
  const identity = { prior: manifest.prior.version, expected: manifest.target.version, feed: upstream.href };
  const state = {};
  let tunnel;
  const directory = await mkdtemp(join(process.env.RUNNER_TEMP, "published-client-"));
  const home = join(directory, "home");
  const aveHome = join(directory, "ave-home");
  const observation = resolve(EVIDENCE, "updater-offer.json");
  const cleanups = [() => rm(directory, { recursive: true, force: true })];
  let failure;
  try {
    await mkdir(home);
    // The browser keeps its implicit loopback bypass for the harness control socket.
    tunnel = await startFeedTunnel({ host: upstream.hostname, port: 443 });
    cleanups.push(() => tunnel.stop());
    const env = prepareElectronLaunchEnv({
      ...process.env, HOME: home, AVE_HOME: aveHome,
      XDG_DATA_HOME: join(home, ".local", "share"),
      AVE_EXTRA_ELECTRON_FLAGS: `--proxy-server=${tunnel.url} --disable-quic`,
    });
    for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "GITHUB_RUNTIME_TOKEN", "ACTIONS_RUNTIME_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"]) {
      delete env[name];
    }
    const file = resolve("published-prior", platform.previous.name);
    if (target === "win") {
      await run(process.execPath, ["scripts/smoke-windows-nsis-installer.mjs", "--hosted-silent", "--hosted-timeout-ms", "340000",
        "--launch-timeout-ms", String(OBSERVATION_MS)], {
        env: {
          ...env, AVE_ALLOW_DISPOSABLE_WINDOWS_INSTALLER_SMOKE: "1", AVE_RELEASE_REHEARSAL: "1",
          AVE_REHEARSAL_VERSION: identity.prior, AVE_REHEARSAL_INSTALLER: file,
          AVE_PUBLISHED_UPDATER_OFFER: observation, AVE_PUBLISHED_EXPECTED_OFFER: identity.expected,
        },
      });
    } else {
      try {
        await observeUnix(target, file, identity.prior, directory, env, cleanups, state);
      } finally {
        await writeFile(observation, JSON.stringify({
          ...updaterObservation(readProductionLogsSince(aveHome, new Map()), identity.expected), feedConfig: state.feedConfig,
        }));
      }
    }
    const offer = JSON.parse(await readFile(observation, "utf8"));
    state.feed = requireOfficialFeedConfig(offer.feedConfig, manifest.feedUrl);
    requireUpdaterOffer(offer, tunnel.evidence);
  } catch (error) {
    failure = error;
  }
  const errors = failure ? [failure] : [];
  try {
    const offer = await readFile(observation, "utf8").then(JSON.parse, () => undefined);
    await writeFile(`${EVIDENCE}/updater.json`, JSON.stringify({
      ...identity, feedConfig: state.feed, tunnel: tunnel?.evidence, offer, failure: failure?.message,
    }, null, 2));
  } catch (error) {
    errors.push(error);
  }
  for (const cleanup of cleanups.reverse()) {
    try {
      await cleanup();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, errors.map((error) => error.message).join("\n"));
}

main().catch(async (error) => {
  const details = failureDetails(error);
  console.error(details);
  await appendFailure("Prior-client update observation", details);
  process.exitCode = 1;
});
