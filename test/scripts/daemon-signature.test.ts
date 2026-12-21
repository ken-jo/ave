import { describe, expect, it, vi } from "vitest";
import { daemonPolicyPin, daemonSigningPolicy, verifyDaemonHost, verifyDaemonSignature } from "../../scripts/lib/daemon-signature.mjs";

const { run } = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("node:child_process", async importOriginal => ({ ...await importOriginal<typeof import("node:child_process")>(), spawnSync: run }));

const TEAM = "ABCDE12345";
const RELEASE = daemonSigningPolicy("release", TEAM);
const HASH = "a".repeat(40);

function report(team: string, flags: string) {
  run.mockReset();
  run.mockReturnValueOnce({ status: 0, stderr: `TeamIdentifier=${team}\nCodeDirectory v=20500 flags=0x10000(${flags})\nCDHash=${HASH}\n` });
  run.mockReturnValueOnce({ status: 0, stderr: "" });
}

describe("signed daemon policy", () => {
  it("pins disabled packages independently of any ambient team and refuses both signature checks", () => {
    const disabled = daemonSigningPolicy("disabled", TEAM);
    expect(JSON.parse(Buffer.from(daemonPolicyPin(disabled), "base64").toString())).toEqual({ profile: "disabled" });
    report(TEAM, "runtime");
    expect(() => verifyDaemonHost("/app", disabled)).toThrow(/disabled/);
    expect(() => verifyDaemonSignature("/ave-core", disabled)).toThrow(/disabled/);
    expect(run).not.toHaveBeenCalled();
  });

  it("requires the same code directory, release team, identifier and library validation in one strict verification", () => {
    report(TEAM, "runtime");
    expect(verifyDaemonSignature("/ave-core", RELEASE)).toBe(HASH);
    const [command, args] = run.mock.calls[1];
    expect(command).toBe("/usr/bin/codesign");
    expect(args).toEqual(["--verify", "--strict", "--test-requirement", expect.any(String), "/ave-core"]);
    expect(args[3].split(" and ")).toEqual([
      `=cdhash H"${HASH}"`, "anchor apple generic",
      "certificate 1[field.1.2.840.113635.100.6.2.6] exists",
      "certificate leaf[field.1.2.840.113635.100.6.1.13] exists",
      `certificate leaf[subject.OU] = "${TEAM}"`, 'identifier "ave-core"',
      '!(entitlement["com.apple.security.cs.disable-library-validation"] exists)',
      '!(entitlement["com.apple.private.security.clear-library-validation"] exists)',
    ]);
  });

  it.each([[TEAM, "none"], ["OTHER12345", "runtime"], ["not set", "adhoc,runtime"]])(
    "refuses team %s and flags %s even with a successful verification", (team, flags) => {
      report(team, flags);
      expect(() => verifyDaemonSignature("/ave-core", RELEASE)).toThrow(/team or hardened runtime/);
    },
  );

  it("refuses an ad hoc host under the release policy", () => {
    report("not set", "adhoc,runtime");
    expect(() => verifyDaemonHost("/app", RELEASE)).toThrow(/team or hardened runtime/);
    expect(run.mock.calls[1][1][3]).toContain(`certificate leaf[subject.OU] = "${TEAM}"`);
  });

  it("requires an explicit profile and configured release team", () => {
    expect(() => daemonSigningPolicy("release")).toThrow(/release signing team/);
    expect(() => daemonSigningPolicy("", TEAM)).toThrow(/release signing team/);
    report("not set", "adhoc");
    expect(verifyDaemonSignature("/ave-core", daemonSigningPolicy("development"))).toBe(HASH);
  });

  it("fails closed when the signature cannot be described", () => {
    run.mockReset().mockReturnValue({ status: 0, stderr: "" });
    expect(() => verifyDaemonSignature("/ave-core", RELEASE)).toThrow(/identity unavailable/);
  });
});
