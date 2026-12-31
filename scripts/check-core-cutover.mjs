// Offline review only. The current release pipeline cannot attest a signed trial,
// a complete loss history, or a later compatibility release. Never authorize a
// change of owner from local measurements or caller-supplied release claims.
import { readFileSync } from "node:fs";
import { resolvePublicReleaseProfile, resolveReleaseProfile } from "./release-profile.mjs";

const read = file => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

function checkoutFacts() {
  const manifest = JSON.parse(read("package.json"));
  const version = /export const CORE_PROTOCOL_VERSION = "(\d+)"/u.exec(read("src/core-protocol/version.ts"))?.[1];
  if (!version) throw new Error("Missing protocol version");
  const schema = JSON.parse(read(`schemas/core-protocol/${version}/protocol.schema.json`)).$defs;
  if (schema.protocolVersion.const !== version) throw new Error("Unexpected protocol schema");

  // A missing dispatch literal helps locate unfinished work. Its presence
  // cannot establish that a method runs, that it owns state or that it is safe.
  const native = read("native/ave-core/src/protocol.rs");
  return {
    publicProfile: resolvePublicReleaseProfile(manifest),
    manualProfile: resolveReleaseProfile({ eventName: "workflow_dispatch", packageJson: manifest }),
    protocol: version,
    nativeProtocol: /const VERSION: &str = "(\d+)"/u.exec(native)?.[1] ?? null,
    missingNativeRequestLiterals: Object.keys(schema.mainToCore.requests).filter(name => !native.includes(JSON.stringify(name))),
    declaresLossNotification: Object.hasOwn(schema.coreToMain.notifications, "core/lost"),
    nativeLockRefusal: /"instanceLock"\s*:\s*"refused:not-requested"/u.test(native),
    hostLockCalls: ["src/desktop-boot.ts", "src/headless-host.ts"].filter(file => read(file).includes("await acquireHostInstanceLock(")),
  };
}

// Alternate baseline and candidate final JSON lines from bench-desktop-interaction.mjs.
// These measurements have no authenticated build, workload or release identity.
function interaction(row) {
  const { units, eventLoop, keyToFrame, frameGap, enterToFirstSend, firstSendToFrame } = row;
  const enterToFirstFrame = enterToFirstSend + firstSendToFrame;
  const values = [eventLoop.p99Ms, eventLoop.maxMs, keyToFrame.p95, frameGap.p95, enterToFirstSend, firstSendToFrame, enterToFirstFrame];
  if (units !== "ms" || eventLoop.process !== "main" || !Number.isSafeInteger(eventLoop.samples) || eventLoop.samples <= 0 ||
    keyToFrame.count !== 30 || !Number.isSafeInteger(frameGap.count) || frameGap.count <= 0 ||
    !values.every(value => Number.isFinite(value) && value >= 0) || eventLoop.p99Ms > eventLoop.maxMs) {
    throw new Error("Invalid interaction run");
  }
  return {
    mainP99: eventLoop.p99Ms, mainMax: eventLoop.maxMs, keyToFrameP95: keyToFrame.p95, frameGapP95: frameGap.p95,
    enterToFirstSend, enterToFirstFrame,
  };
}

function compareInteractions(input) {
  const lines = input.trim().split(/\r?\n/u);
  if (lines.length % 2 !== 0) throw new Error("Incomplete interaction pair");
  const runs = lines.map(line => interaction(JSON.parse(line)));
  const baseline = runs.filter((_, index) => index % 2 === 0);
  const candidate = runs.filter((_, index) => index % 2 !== 0);
  const ranges = {};
  for (const key of Object.keys(runs[0])) {
    const values = baseline.map((run, index) => candidate[index][key] - run[key]);
    ranges[key] = { min: Math.min(...values), max: Math.max(...values) };
  }
  return {
    pairs: baseline.length,
    fewerThanSevenPairs: baseline.length < 7,
    candidateMinusBaselineMs: ranges,
    // Reference targets for triage. A callback is not a physical display timestamp.
    aboveTargetRuns: {
      mainP99Over16: candidate.filter(run => run.mainP99 > 16).length,
      mainMaxOver50: candidate.filter(run => run.mainMax > 50).length,
      keyToFrameP95Over50: candidate.filter(run => run.keyToFrameP95 > 50).length,
      firstSendRegressionOver5: candidate.filter((run, i) => run.enterToFirstSend - baseline[i].enterToFirstSend > 5).length,
    },
  };
}

const report = {
  defaultOwner: {
    decision: "hold",
    unverified: [
      ...["Windows", "macOS", "Linux"].map(os => `${os} signed desktop and headless trials of the same core build`),
      "Full CI and three-platform end-to-end startup, interruption, approval retirement, child cleanup, reconnect and shutdown",
      "One authenticated owner chosen before profile access, with permission, recovery, ordered event and request parity",
      "Single writer, per-client capabilities, revocation on disconnect and last-client shutdown",
      "Approved permission and restart semantics, including confinement after restart and absence of a live desktop",
      "An internal release with complete exposure and incident records showing zero core/lost regressions",
      "Matched release measurements of input, frame gaps, first output, search, memory and tool time",
      "Previous startup route retained for a release",
    ],
  },
  removeEmbedded: {
    decision: "hold",
    unverified: [
      "Verified default-owner prerequisites and a separate subsequent release retaining the previous startup route",
      "Single desktop, headless and command owner with existing profile and recovery compatibility",
      "Lock suites, import cycles, headless bundle boundary and packaging checks",
      "Release startup time and bundle size before and after removal",
    ],
  },
};

process.exitCode = 1;
try {
  report.checkout = checkoutFacts();
  const args = process.argv.slice(2);
  if (args.length) {
    if (args.length !== 1 || args[0] !== "--interaction-pairs") throw new Error("Unexpected argument");
    report.interactions = compareInteractions(readFileSync(0, "utf8"));
  }
} catch {
  process.exitCode = 2;
  report.error = "Cannot verify checkout or input. Supply only --interaction-pairs with alternating benchmark JSON lines on stdin, or omit it.";
}
console.log(JSON.stringify(report, null, 2));
