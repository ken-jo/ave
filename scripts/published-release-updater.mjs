import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as httpServer } from "node:http";
import { createServer as httpsServer } from "node:https";
import { once } from "node:events";
import { join, resolve } from "node:path";
import { macKeychainArgs, readMacAppSignatureInfo } from "./lib/macos-keychain-args.mjs";
import { readProductionLogsSince } from "./lib/packaged-smoke-readiness.mjs";
import { isOfficialFeedRead, requireUpdaterOffer, updaterObservation } from "./lib/published-updater-observation.mjs";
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

async function relayIdentity(directory, hostname) {
  const ca = join(directory, "root.pem");
  const cert = join(directory, "feed.pem");
  const key = join(directory, "feed.key");
  await writeFile(join(directory, "feed.ext"), `subjectAltName=DNS:${hostname}\nextendedKeyUsage=serverAuth\n`);
  const openssl = (args) => run("openssl", args, { cwd: directory, stdio: "ignore" });
  await openssl(["req", "-new", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-keyout", "root.key", "-out", "root.pem", "-subj", "/CN=Published Verification Relay",
    "-addext", "basicConstraints=critical,CA:true,pathlen:0", "-addext", "keyUsage=critical,keyCertSign"]);
  await openssl(["req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", "feed.key", "-out", "feed.csr",
    "-subj", `/CN=${hostname}`]);
  await openssl(["x509", "-req", "-in", "feed.csr", "-CA", "root.pem", "-CAkey", "root.key",
    "-CAcreateserial", "-out", "feed.pem", "-days", "1", "-extfile", "feed.ext"]);
  await rm(join(directory, "root.key"));
  return { ca, cert: await readFile(cert), key: await readFile(key) };
}

async function trustRelay(target, ca, home, cleanups) {
  const thumbprint = new X509Certificate(await readFile(ca)).fingerprint.replaceAll(":", "");
  if (target === "mac") {
    const keychain = "/Library/Keychains/System.keychain";
    cleanups.push(
      () => run("sudo", ["security", "delete-certificate", "-Z", thumbprint, keychain]),
      () => run("sudo", ["security", "remove-trusted-cert", "-d", ca]),
    );
    await run("sudo", ["security", "add-trusted-cert", "-d", "-r", "trustRoot", "-p", "ssl", "-k", keychain, ca]);
  } else if (target === "win") {
    cleanups.push(() => run("certutil.exe", ["-user", "-delstore", "Root", thumbprint]));
    await run("certutil.exe", ["-user", "-addstore", "Root", ca]);
  } else {
    // Older and newer browser builds look in different NSS database locations.
    for (const path of [".pki/nssdb", ".local/share/pki/nssdb"]) {
      const dir = join(home, path);
      await mkdir(dir, { recursive: true });
      await run("certutil", ["-N", "-d", `sql:${dir}`, "--empty-password"]);
      await run("certutil", ["-A", "-d", `sql:${dir}`, "-t", "C,,", "-n", "Published Verification Relay", "-i", ca]);
    }
  }
}

async function startRelay(upstream, fingerprint, credentials, checks) {
  const secure = httpsServer(credentials, async (request, response) => {
    try {
      const url = new URL(request.url, upstream.origin);
      if (request.url !== upstream.pathname + url.search || request.headers.host !== upstream.host ||
          !isOfficialFeedRead(request.method, url, upstream)) {
        checks.deniedFeedRequests += 1;
        response.writeHead(403).end();
        return;
      }
      const actual = await fetch(url, {
        method: "GET", redirect: "error", signal: AbortSignal.timeout(15_000),
        headers: { "Cache-Control": "no-cache" },
      });
      checks.status = actual.status;
      assert.equal(actual.status, 200, "Official updater feed returned an error");
      // The initial inventory has already bounded the feed, but it is mutable.
      const chunks = [];
      let size = 0;
      for await (const chunk of actual.body) {
        size += chunk.length;
        assert.ok(size <= 4 * 1024 ** 2, "Updater feed exceeded 4 MiB");
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      checks.sha256 = createHash("sha256").update(bytes).digest("hex");
      assert.equal(checks.sha256, fingerprint, "Official updater feed changed during prior-client observation");
      checks.served += 1;
      response.writeHead(200, { "Content-Type": actual.headers.get("content-type"), "Cache-Control": "no-store" }).end(bytes);
    } catch (error) {
      checks.error = error.message;
      response.writeHead(502).end();
    }
  });

  const proxy = httpServer((_request, response) => response.writeHead(403).end());
  const sockets = new Set();
  proxy.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  proxy.on("connect", (request, socket, head) => {
    if (request.url !== `${upstream.hostname}:443`) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) socket.unshift(head);
    secure.emit("connection", socket);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  return {
    url: `http://127.0.0.1:${proxy.address().port}`,
    stop() {
      for (const socket of sockets) socket.destroy();
      proxy.close();
    },
  };
}

async function observeUnix(target, file, version, directory, env, cleanups) {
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
    await run(process.execPath, ["scripts/verify-macos-package-arch.mjs", app]);
    await verifyRehearsalAppVersion(join(app, "Contents", "Resources", "app.asar"), version);
    macSignatureInfo = readMacAppSignatureInfo(app);
    console.log(`Prior app keychain mode: ${macKeychainArgs(macSignatureInfo).length === 0 ? "real" : "mock"}`);
    executable = join(app, "Contents", "MacOS", "Ave");
  } else {
    assert.equal(process.arch, "x64");
    await chmod(file, 0o700);
    await run(file, ["--appimage-extract", "resources/app.asar"], { cwd: directory, env });
    await verifyRehearsalAppVersion(join(directory, "squashfs-root", "resources", "app.asar"), version);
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
  assert.match(upstream.hostname, /^[a-z0-9.-]+$/u);
  const identity = { prior: manifest.prior.version, expected: manifest.target.version, feed: upstream.href };
  const checks = { served: 0, deniedFeedRequests: 0 };
  const directory = await mkdtemp(join(process.env.RUNNER_TEMP, "published-client-"));
  const home = join(directory, "home");
  const aveHome = join(directory, "ave-home");
  const observation = resolve(EVIDENCE, "updater-offer.json");
  const cleanups = [() => rm(directory, { recursive: true, force: true })];
  let failure;
  try {
    await mkdir(home);
    const relayCert = await relayIdentity(directory, upstream.hostname);
    await trustRelay(target, relayCert.ca, home, cleanups);
    const relay = await startRelay(upstream, manifest.feeds[platform.feed], relayCert, checks);
    cleanups.push(async () => relay.stop());
    const env = prepareElectronLaunchEnv({
      ...process.env, HOME: home, AVE_HOME: aveHome,
      XDG_DATA_HOME: join(home, ".local", "share"),
      AVE_EXTRA_ELECTRON_FLAGS: `--proxy-server=${relay.url} --proxy-bypass-list=<-loopback> --disable-quic`,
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
        await observeUnix(target, file, identity.prior, directory, env, cleanups);
      } finally {
        await writeFile(observation, JSON.stringify(updaterObservation(readProductionLogsSince(aveHome, new Map()), identity.expected)));
      }
    }
    const offer = JSON.parse(await readFile(observation, "utf8"));
    assert.ok(checks.served > 0 && !checks.error && checks.deniedFeedRequests === 0,
      `No clean official feed GET observed: ${JSON.stringify(checks)}`);
    requireUpdaterOffer(offer);
  } catch (error) {
    failure = error;
  }
  const errors = failure ? [failure] : [];
  try {
    const offer = await readFile(observation, "utf8").then(JSON.parse, () => undefined);
    await writeFile(`${EVIDENCE}/updater.json`, JSON.stringify({
      ...identity, ...checks, offer, failure: failure?.message,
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
