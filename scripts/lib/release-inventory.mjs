import { createRequire } from "node:module";
import { FEED_FILES, MAC_FEED_FILE, planR2Upload } from "./release-channel.mjs";
import { requireStableReleaseVersion, resolvePublicReleaseProfile } from "../release-profile.mjs";

const require = createRequire(import.meta.url);
const builderRequire = createRequire(require.resolve("app-builder-lib/package.json"));
const { PlatformPackager } = require("app-builder-lib");
const { Arch } = builderRequire("builder-util/out/arch.js");

export const CHECKSUM_FILE = "SHA256SUMS";

// The tag matrix builds these targets. Only the designated updater targets
// produce the feed's primary payload, and only some targets emit blockmaps.
const PLATFORMS = {
  mac: {
    arch: Arch.arm64,
    feed: MAC_FEED_FILE,
    targets: [
      { ext: "dmg", blockmap: true, update: true },
      { ext: "zip", blockmap: true, update: true, primary: true },
    ],
  },
  win: {
    arch: Arch.x64,
    feed: "latest.yml",
    targets: [{ ext: "exe", options: "nsis", blockmap: true, update: true, primary: true }, { ext: "zip" }],
  },
  linux: {
    arch: Arch.x64,
    feed: "latest-linux.yml",
    targets: [{ ext: "AppImage", options: "appImage", update: true, primary: true }, { ext: "deb" }, { ext: "rpm" }],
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

export function releaseInventory({ packageJson, version, profile, readFeed }) {
  requireStableReleaseVersion(version, "candidate version");
  const { distributionChannel, signingMode } = resolvePublicReleaseProfile(packageJson);
  if (profile !== `${distributionChannel}/${signingMode}`) {
    throw new Error(`Unsupported release profile ${JSON.stringify(profile)}; expected public/unsigned`);
  }

  const byPlatform = {};
  const feeds = {};
  for (const [os, { arch, feed, targets }] of Object.entries(PLATFORMS)) {
    const installers = [];
    const blockmaps = [];
    const updates = [];
    let primary;
    for (const target of targets) {
      const name = artifactName(packageJson.build, version, os, arch, target);
      installers.push(name);
      if (target.blockmap) blockmaps.push(`${name}.blockmap`);
      if (target.update) updates.push(name);
      if (target.primary) primary = name;
    }
    byPlatform[os] = { installers, blockmaps, feed };
    feeds[feed] = { primary, updates };
  }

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
