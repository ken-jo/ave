import { createRequire } from "node:module";
import { FEED_FILES, MAC_FEED_FILE, planR2Upload } from "./release-channel.mjs";
import { requireStableReleaseVersion, resolvePublicReleaseProfile } from "../release-profile.mjs";

const require = createRequire(import.meta.url);
const builderRequire = createRequire(require.resolve("app-builder-lib/package.json"));
const { Platform, PlatformPackager } = require("app-builder-lib");
const { archFromString } = builderRequire("builder-util/out/arch.js");
const { computeArchToTargetNamesMap } = builderRequire("./out/targets/targetFactory.js");
const { valid } = builderRequire("semver");

export const CHECKSUM_FILE = "SHA256SUMS";

// Describe the artifacts produced by each supported target. The workflow and
// builder configuration select the platforms, architectures and targets.
const ARTIFACT_RULES = {
  mac: {
    platform: Platform.MAC,
    feed: MAC_FEED_FILE,
    targets: {
      dmg: { ext: "dmg", blockmap: true, update: true },
      zip: { ext: "zip", blockmap: true, update: true, primary: true },
    },
  },
  win: {
    platform: Platform.WINDOWS,
    feed: "latest.yml",
    targets: {
      nsis: { ext: "exe", options: "nsis", blockmap: true, update: true, primary: true },
      zip: { ext: "zip" },
    },
  },
  linux: {
    platform: Platform.LINUX,
    feed: "latest-linux.yml",
    targets: {
      appimage: { ext: "AppImage", options: "appImage", update: true, primary: true },
      deb: { ext: "deb" },
      rpm: { ext: "rpm" },
    },
  },
};

function artifactName(build, version, os, arch, target) {
  const packager = Object.assign(Object.create(PlatformPackager.prototype), {
    info: { config: build },
    platform: { buildConfigurationKey: os },
    platformSpecificBuildOptions: build[os],
    appInfo: { version, sanitizedProductName: build.productName },
  });
  const options = build[target.options ?? target.ext];
  const { pattern, isUserForced } = packager.artifactPatternConfig(options);
  if (!isUserForced || /\$\{(?!productName\}|version\}|os\}|arch\}|ext\})/u.test(pattern)) {
    throw new Error(`Unsupported artifact name pattern for ${os}/${target.ext}`);
  }
  const name = packager.expandArtifactNamePattern(options, target.ext, arch);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(name)) {
    throw new Error(`Invalid release asset basename ${JSON.stringify(name)}`);
  }
  return name;
}

export function releaseInventory({ packageJson, workflow, version, profile, readFeed }) {
  requireStableReleaseVersion(version, "candidate version");
  if (!valid(version)) throw new Error(`Candidate version ${version} exceeds the builder's semver bounds`);
  const { distributionChannel, signingMode } = resolvePublicReleaseProfile(packageJson);
  if (profile !== `${distributionChannel}/${signingMode}`) {
    throw new Error(`Unsupported release profile ${JSON.stringify(profile)}; expected public/unsigned`);
  }

  const byPlatform = {};
  const feeds = {};
  const matrix = workflow.jobs.installers.strategy.matrix.include;
  for (const { target: os, arch: archName } of matrix) {
    if (!Object.hasOwn(ARTIFACT_RULES, os) || Object.hasOwn(byPlatform, os)) {
      throw new Error(`Unknown or duplicate release platform ${os}`);
    }
    const { platform, feed, targets } = ARTIFACT_RULES[os];
    const arch = archFromString(archName);
    const configured = computeArchToTargetNamesMap(new Map([[arch, []]]), {
      platformSpecificBuildOptions: packageJson.build[os],
    }, platform);
    if (configured.size !== 1) throw new Error(`Builder targets disagree with the release architecture for ${os}`);
    const installers = [];
    const blockmaps = [];
    const updates = [];
    let primary;
    for (const type of configured.get(arch)) {
      const key = type.toLowerCase().trim();
      if (!Object.hasOwn(targets, key)) throw new Error(`Unsupported release target ${os}/${type}`);
      const target = targets[key];
      const name = artifactName(packageJson.build, version, os, arch, target);
      installers.push(name);
      if (target.blockmap) blockmaps.push(`${name}.blockmap`);
      if (target.update) updates.push(name);
      if (target.primary) primary = name;
    }
    if (!primary) throw new Error(`No primary updater target for ${os}`);
    byPlatform[os] = { installers, blockmaps, feed };
    feeds[feed] = { primary, updates };
  }
  if (FEED_FILES.some((feed) => !Object.hasOwn(feeds, feed))) throw new Error("Release matrix is missing updater platforms");

  const files = [...Object.values(byPlatform).flatMap(({ installers, blockmaps }) => [...installers, ...blockmaps]), ...FEED_FILES];
  if (new Set([...files, CHECKSUM_FILE]).size !== files.length + 1) {
    throw new Error("Release inventory contains duplicate basenames");
  }
  const tag = `v${version}`;
  const r2 = planR2Upload({
    packageJson: { ...packageJson, version },
    tag,
    files,
    // Without staged bytes, provide only the expected version and primary
    // reference so the same planner can calculate the exact operation order.
    readFeed: readFeed ?? ((name) => `version: ${version}\npath: ${feeds[name].primary}\n`),
  });
  return {
    tag, byPlatform, feeds, files, checksums: CHECKSUM_FILE,
    r2: { feedUrl: r2.channel.feedUrl, operations: r2.operations },
    macFeed: readFeed ? r2.macFeed : undefined,
  };
}
