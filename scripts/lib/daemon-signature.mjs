import { spawnSync } from "node:child_process";

function codesign(args, timeout) {
  const result = spawnSync("/usr/bin/codesign", args, {
    encoding: "utf8", env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, timeout, maxBuffer: 65536,
  });
  if (result.error || result.status !== 0) throw new Error("Helper daemon signature requirement failed");
  return result.stderr;
}

function macSignature(file, timeout) {
  const report = codesign(["--display", "--verbose=4", file], timeout);
  const hash = /^CDHash=([0-9a-f]{40})$/mu.exec(report)?.[1];
  const team = /^TeamIdentifier=([A-Z0-9]{10}|not set)$/mu.exec(report)?.[1];
  const flags = /^CodeDirectory .*flags=0x[0-9a-f]+\(([^)]*)\)/mu.exec(report)?.[1];
  if (!hash || !team || !flags || (team === "not set" && !flags.split(",").includes("adhoc"))) {
    throw new Error("Helper daemon signature identity unavailable");
  }
  return { hash, team: team === "not set" ? undefined : team, runtime: flags.split(",").includes("runtime") };
}

function releaseTeam(policy) {
  if (policy?.profile === "disabled") throw new Error("Helper daemon disabled in unsigned package");
  if (policy?.profile === "development") return undefined;
  if (policy?.profile !== "release" || typeof policy.team !== "string" || !/^[A-Z0-9]{10}$/u.test(policy.team)) {
    throw new Error("Invalid helper daemon release signing team");
  }
  return policy.team;
}

export function daemonSigningPolicy(profile, team) {
  if (profile === "disabled") return { profile };
  const policy = profile === "development" ? { profile } : { profile, team };
  releaseTeam(policy);
  return policy;
}

export function daemonPolicyPin(policy) {
  if (policy?.profile !== "disabled") releaseTeam(policy);
  return Buffer.from(JSON.stringify(policy)).toString("base64");
}

// Bind verification and the live process check to the same code directory.
// The observed host signature never selects the signing profile.
function verifySignature(file, policy, daemon, timeout) {
  const team = releaseTeam(policy);
  const signature = macSignature(file, timeout);
  const requirements = [`cdhash H"${signature.hash}"`];
  if (team !== undefined) {
    requirements.push(
      "anchor apple generic", "certificate 1[field.1.2.840.113635.100.6.2.6] exists",
      "certificate leaf[field.1.2.840.113635.100.6.1.13] exists",
      `certificate leaf[subject.OU] = "${team}"`,
    );
    if (daemon) requirements.push(
      'identifier "ave-core"',
      '!(entitlement["com.apple.security.cs.disable-library-validation"] exists)',
      '!(entitlement["com.apple.private.security.clear-library-validation"] exists)',
    );
  }
  codesign(["--verify", "--strict", "--test-requirement", `=${requirements.join(" and ")}`, file], timeout);
  if (team !== undefined && (!signature.runtime || signature.team !== team)) {
    throw new Error("Helper daemon signing team or hardened runtime mismatch");
  }
  return signature.hash;
}

export function verifyDaemonHost(file, policy, timeout) {
  return verifySignature(file, policy, false, timeout);
}

export function verifyDaemonSignature(file, policy, timeout) {
  return verifySignature(file, policy, true, timeout);
}
