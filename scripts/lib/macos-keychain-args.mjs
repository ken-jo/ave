import { spawnSync } from "node:child_process";

const UNSIGNED_DESCRIPTION = /code object is not signed at all/iu;

export function macKeychainArgs(signatureInfo) {
  const hasIdentity = /^Authority=.+$/mu.test(signatureInfo);
  const isAdHoc = /^Signature=adhoc$/mu.test(signatureInfo);
  return hasIdentity && !isAdHoc ? [] : ["--use-mock-keychain"];
}

export function readMacAppSignatureInfo(appBundle, run = spawnSync) {
  const result = run("codesign", ["-dv", "--verbose=2", appBundle], {
    encoding: "utf8",
    shell: false,
  });
  if (result.error) {
    throw new Error(`codesign could not inspect the packaged app: ${result.error.message}`);
  }
  const signatureInfo = [result.stdout, result.stderr].filter(Boolean).join("\n");
  if (result.status !== 0 && !UNSIGNED_DESCRIPTION.test(signatureInfo)) {
    throw new Error(
      `codesign could not describe the packaged app (status ${result.status ?? "unknown"}): ${signatureInfo.trim() || "no output"}`,
    );
  }
  return signatureInfo;
}
