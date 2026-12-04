import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { checkMxcReleaseGateProducer } from "./check-mxc-release-gate-producer.mjs";

const TAG_RECEIPT_PREFIX = "MXC-Windows-Acceptance: ";
const SHA256 = /^[a-f0-9]{64}$/u;
const RUN_ID = /^[1-9][0-9]*$/u;
const ASSET_NAME = /^[A-Za-z0-9_+-][A-Za-z0-9._+-]*\.(?:exe|zip|blockmap|yml)$/u;
const ARTIFACT_DIGEST = /^sha256:[a-f0-9]{64}$/u;

function hasExactAssets(expected, actual) {
  if (!actual || typeof actual !== "object" || Array.isArray(actual)) return false;
  const names = Object.keys(expected);
  return Object.keys(actual).length === names.length
    && names.every((name) => Object.hasOwn(actual, name) && actual[name] === expected[name]);
}

function checkAssetInventory(assets, installerSha256) {
  if (!assets || typeof assets !== "object" || Array.isArray(assets)) throw new Error("Missing Windows acceptance asset inventory");
  const names = Object.keys(assets);
  const installers = names.filter((name) => name.endsWith("-windows-x64-setup.exe"));
  if (installers.length !== 1 || !names.some((name) => name.endsWith(".zip")) || !names.includes("latest.yml")
    || names.some((name) => !ASSET_NAME.test(name) || typeof assets[name] !== "string" || !SHA256.test(assets[name]))) {
    throw new Error("Unexpected Windows candidate asset set");
  }
  if (assets[installers[0]] !== installerSha256) throw new Error("Windows installer differs from installed acceptance");
}

const ACCEPTANCE_GROUPS = {
  install: ["protectedInstall", "normalBoot", "registeredRecord", "missingRecordRefused", "invalidRecordRefused"],
  holders: ["pluginEntry", "worker", "stdioMcp", "userHook", "pluginHook", "offlineInference"],
  n1: ["pluginHandshake", "mcpInitializeCallStop", "trustedHookEvent", "physicalCwd", "effectiveToken", "treeTeardown"],
  n2: ["firstDecision", "exactTrustReuse", "revocation", "definitionOrGenerationChange", "denial",
    "staleApproval", "cancellation", "replacement", "noUnauthorizedOrDuplicateStarts", "eligibleCasesChooseMxc"],
};

export function readWindowsTagAcceptance(tag, { name, sourceSha }) {
  if (!/^[a-f0-9]{40}$/u.test(sourceSha) || tag?.tag !== name || tag?.object?.type !== "commit" || tag.object.sha !== sourceSha) {
    throw new Error("The protected annotated tag must name the exact release commit");
  }
  const lines = typeof tag.message === "string" ? tag.message.split(/\r?\n/u).filter((line) => line.startsWith(TAG_RECEIPT_PREFIX)) : [];
  if (lines.length !== 1) throw new Error("The protected tag must explicitly select one accepted Windows candidate");
  const acceptance = JSON.parse(lines[0].slice(TAG_RECEIPT_PREFIX.length));
  if (acceptance?.schema !== 1 || acceptance.arch !== "x64" || acceptance.sourceSha !== sourceSha
    || typeof acceptance.runId !== "string" || !RUN_ID.test(acceptance.runId)
    || ![acceptance.payloadSha256, acceptance.installerSha256, acceptance.installedExeSha256].every((hash) => typeof hash === "string" && SHA256.test(hash))) {
    throw new Error("Windows acceptance identity does not match the x64 release");
  }
  if (typeof acceptance.artifactId !== "string" || !RUN_ID.test(acceptance.artifactId)
    || typeof acceptance.artifactDigest !== "string" || !ARTIFACT_DIGEST.test(acceptance.artifactDigest)) {
    throw new Error("Missing Windows acceptance artifact identity");
  }
  checkAssetInventory(acceptance.assets, acceptance.installerSha256);
  for (const [group, fields] of Object.entries(ACCEPTANCE_GROUPS)) {
    const observed = acceptance[group];
    if (!observed || Object.keys(observed).length !== fields.length || fields.some((field) => observed[field] !== true)) {
      throw new Error(`Incomplete installed Windows acceptance: ${group}`);
    }
  }
  return acceptance;
}

export function checkWindowsCandidateRun(run, acceptance, repository) {
  return checkMxcReleaseGateProducer(run, {
    runId: acceptance.runId, repository, headSha: acceptance.sourceSha,
    workflow: ".github/workflows/build-installers.yml",
  });
}

export function checkWindowsCandidateArtifact(artifact, acceptance) {
  if (String(artifact?.id) !== acceptance.artifactId || String(artifact.workflow_run?.id) !== acceptance.runId
    || artifact.name !== "mxc-windows-candidate-x64" || artifact.expired !== false || artifact.digest !== acceptance.artifactDigest) {
    throw new Error("Windows candidate artifact identity did not match installed acceptance");
  }
}

export async function hashReleaseFile(file) {
  if (!lstatSync(file).isFile()) throw new Error(`Release asset is not a regular file: ${file}`);
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest("hex");
}

export async function checkAcceptedWindowsAssets(directory, acceptance) {
  checkAssetInventory(acceptance.assets, acceptance.installerSha256);
  const entries = readdirSync(directory).sort();
  if (entries.length !== 2 || entries[0] !== "assets" || entries[1] !== "candidate.json") {
    throw new Error("Unexpected Windows candidate contents");
  }
  const manifest = path.join(directory, "candidate.json");
  if (!lstatSync(manifest).isFile()) throw new Error("Missing Windows candidate manifest");
  const candidate = JSON.parse(readFileSync(manifest, "utf8"));
  if (candidate?.schema !== 1 || candidate.arch !== acceptance.arch || candidate.sourceSha !== acceptance.sourceSha
    || candidate.runId !== acceptance.runId || candidate.payloadSha256 !== acceptance.payloadSha256
    || candidate.executableSha256 !== acceptance.installedExeSha256) throw new Error("Windows candidate identity did not match installed acceptance");
  if (!hasExactAssets(acceptance.assets, candidate.assets)) throw new Error("Windows candidate manifest differs from installed acceptance");
  const assetsDirectory = path.join(directory, "assets");
  if (!lstatSync(assetsDirectory).isDirectory()) throw new Error("Missing Windows candidate assets");
  const names = readdirSync(assetsDirectory);
  if (names.length !== Object.keys(acceptance.assets).length || names.some((name) => !Object.hasOwn(acceptance.assets, name))) {
    throw new Error("Unexpected Windows candidate asset set");
  }
  for (const name of names) {
    if (await hashReleaseFile(path.join(assetsDirectory, name)) !== acceptance.assets[name]) {
      throw new Error(`Windows candidate asset changed: ${name}`);
    }
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [action, tagFile, ...args] = process.argv.slice(2);
  const { GITHUB_REF_NAME: name, GITHUB_SHA: sourceSha, GITHUB_REPOSITORY: repository } = process.env;
  const acceptance = readWindowsTagAcceptance(JSON.parse(readFileSync(tagFile, "utf8")), { name, sourceSha });
  if (action === "select" && args.length === 0) console.log(acceptance.runId, acceptance.artifactId);
  else if (action === "check-run" && args.length === 1) {
    checkWindowsCandidateRun(JSON.parse(readFileSync(args[0], "utf8")), acceptance, repository);
  } else if (action === "check-artifact" && args.length === 1) {
    checkWindowsCandidateArtifact(JSON.parse(readFileSync(args[0], "utf8")), acceptance);
  } else if (action === "check-assets" && args.length === 1) {
    await checkAcceptedWindowsAssets(args[0], acceptance);
  } else throw new Error("Expected select <tag>, check-run <tag> <run>, check-artifact <tag> <artifact>, or check-assets <tag> <candidate>");
}
