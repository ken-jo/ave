import { describe, expect, it, vi } from "vitest";
import { verifyDaemonSignature } from "../../scripts/lib/daemon-signature.mjs";

const { run } = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("node:child_process", async importOriginal => ({ ...await importOriginal<typeof import("node:child_process")>(), spawnSync: run }));

const TEAM = "ABCDE12345";
const HASH = "a".repeat(40);

function report(team: string, flags: string) {
  run.mockReset();
  run.mockReturnValueOnce({ status: 0, stderr: `TeamIdentifier=${team}\nCodeDirectory v=20500 flags=0x10000(${flags})\nCDHash=${HASH}\n` });
  run.mockReturnValueOnce({ status: 0, stderr: "" });
}

describe("signed daemon policy", () => {
  it("requires the same code directory, release team, identifier and library validation in one strict verification", () => {
    report(TEAM, "runtime");
    expect(verifyDaemonSignature("/ave-core", TEAM)).toBe(HASH);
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
      expect(() => verifyDaemonSignature("/ave-core", TEAM)).toThrow(/team or hardened runtime/);
    },
  );

  it("fails closed when the signature cannot be described", () => {
    run.mockReset().mockReturnValue({ status: 0, stderr: "" });
    expect(() => verifyDaemonSignature("/ave-core", TEAM)).toThrow(/identity unavailable/);
  });
});
