import { describe, expect, it, vi } from "vitest";
import {
  macKeychainArgs,
  readMacAppSignatureInfo,
} from "../../scripts/lib/macos-keychain-args.mjs";

describe("macOS packaged smoke keychain selection", () => {
  it("keeps the real keychain for an identity-signed app", () => {
    expect(macKeychainArgs("Signature=Developer ID\nAuthority=Developer ID Application: Example\n")).toEqual([]);
  });

  it("uses the mock keychain for an ad-hoc-signed app", () => {
    expect(macKeychainArgs("Signature=adhoc\nTeamIdentifier=not set\n")).toEqual(["--use-mock-keychain"]);
  });

  it("uses the mock keychain for an unsigned app", () => {
    const run = vi.fn(() => ({
      status: 1,
      stdout: "",
      stderr: "/tmp/Ave.app: code object is not signed at all\n",
    }));

    const signatureInfo = readMacAppSignatureInfo("/tmp/Ave.app", run);

    expect(run).toHaveBeenCalledWith(
      "codesign",
      ["-dv", "--verbose=2", "/tmp/Ave.app"],
      { encoding: "utf8", shell: false },
    );
    expect(macKeychainArgs(signatureInfo)).toEqual(["--use-mock-keychain"]);
  });

  it("fails clearly when codesign cannot run", () => {
    const run = vi.fn(() => ({
      error: new Error("not found"),
      status: null,
      stdout: "",
      stderr: "",
    }));

    expect(() => readMacAppSignatureInfo("/tmp/Ave.app", run)).toThrow("codesign could not inspect the packaged app");
  });
});
