import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const script = fileURLToPath(new URL("../../scripts/check-core-cutover.mjs", import.meta.url));

function inspect(input?: string, args = input === undefined ? [] : ["--interaction-pairs"], expectedStatus = 1) {
  const result = spawnSync(process.env.AVE_TEST_NODE_EXEC_PATH ?? process.execPath, [script, ...args], {
    input, encoding: "utf8", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(expectedStatus);
  const report = JSON.parse(result.stdout);
  expect(report.defaultOwner.decision).toBe("hold");
  expect(report.removeEmbedded.decision).toBe("hold");
  return report;
}

it("reports the actual release profiles and which side of the protocol still owns the lock", () => {
  const { checkout, defaultOwner, removeEmbedded } = inspect();
  expect(checkout.publicProfile).toEqual({ distributionChannel: "public", signingMode: "unsigned" });
  expect(checkout.manualProfile).toEqual({ distributionChannel: "internal", signingMode: "internal-candidate" });
  expect(checkout.hostLockCalls).toEqual(["src/desktop-boot.ts", "src/headless-host.ts"]);
  expect(checkout.nativeProtocol).toBe(checkout.protocol);
  expect(checkout.nativeLockRefusal).toBe(true);
  expect(checkout.declaresLossNotification).toBe(false);
  expect(checkout.missingNativeRequestLiterals).toEqual(expect.arrayContaining(["turn/start", "approval/answer"]));
  expect(checkout.missingNativeRequestLiterals).not.toContain("core/ping");
  for (const os of ["Windows", "macOS", "Linux"]) {
    expect(defaultOwner.unverified).toContainEqual(expect.stringContaining(`${os} signed`));
  }
  expect(defaultOwner.unverified).toContainEqual(expect.stringMatching(/internal release.*zero core\/lost/u));
  expect(removeEmbedded.unverified).toContainEqual(expect.stringMatching(/separate subsequent release.*previous startup route/u));
});

const sample = {
  units: "ms", eventLoop: { process: "main", samples: 501, p99Ms: 16, maxMs: 50 },
  keyToFrame: { count: 30, p95: 50 }, frameGap: { count: 120, p95: 18 },
  enterToFirstSend: 80, firstSendToFrame: 11,
};

function lines(...rows: unknown[]) {
  return `${rows.map(row => JSON.stringify(row)).join("\n")}\n`;
}

it("compares each run to its own baseline without treating faster frames as a release receipt", () => {
  const slower = {
    ...sample, eventLoop: { ...sample.eventLoop, p99Ms: 17, maxMs: 51 }, keyToFrame: { count: 30, p95: 51 },
    enterToFirstSend: 86, firstSendToFrame: 2,
  };
  const { interactions } = inspect(lines(sample, slower, slower, sample));
  expect(interactions).toMatchObject({
    pairs: 2, fewerThanSevenPairs: true,
    candidateMinusBaselineMs: { enterToFirstSend: { min: -6, max: 6 }, enterToFirstFrame: { min: -3, max: 3 } },
    aboveTargetRuns: { mainP99Over16: 1, mainMaxOver50: 1, keyToFrameP95Over50: 1, firstSendRegressionOver5: 1 },
  });
});

it("cannot promote a candidate even with seven pairs at target and self-declared approvals", () => {
  const claims = { signed: true, coreLost: 0, internalRelease: true, compatibilityRelease: true };
  const { interactions, defaultOwner } = inspect(lines(sample, { ...sample, ...claims, enterToFirstSend: 85 }).repeat(7));
  expect(interactions.fewerThanSevenPairs).toBe(false);
  expect(Object.values(interactions.aboveTargetRuns)).toEqual([0, 0, 0, 0]);
  expect(defaultOwner.unverified).toContainEqual(expect.stringContaining("core/lost"));
  expect(inspect(undefined, ["--approve"], 2).error).toBeDefined();
});

it.each([
  ["a missing candidate", lines(sample)],
  ["boolean claims", lines({ signed: true }, { signed: true })],
  ["an empty histogram", lines(sample, { ...sample, eventLoop: { ...sample.eventLoop, samples: 0 } })],
  ["overflowing first-frame timing", lines(sample, { ...sample, enterToFirstSend: Number.MAX_VALUE, firstSendToFrame: Number.MAX_VALUE })],
  ["invalid units", lines({ ...sample, units: "s" }, sample)],
  ["a truncated record", `${lines(sample)}{`],
])("holds both decisions and rejects %s", (_, input) => {
  const report = inspect(input, undefined, 2);
  expect(report.error).toBeDefined();
  expect(report.interactions).toBeUndefined();
});
