#!/usr/bin/env node
// Derive the upload plan from the shared release channel; dry runs need no credentials or network.
// Versioned objects are immutable: identical reruns pass and different bytes fail.
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { awsRunner, put, putVersioned } from "./lib/r2-objects.mjs";
import { MAC_FEED_FILE, missingSecrets, planR2Upload } from "./lib/release-channel.mjs";
import { devBuild, pruneDevBuilds, readDevLatest, shouldPublishDevBuild, writeDevLatest } from "./lib/dev-release.mjs";

const TAG = "[upload-release-r2]";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const options = { dir: undefined, tag: undefined, dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--check-dev" || arg === "--prune-dev") options[arg.slice(2)] = true;
    else if (arg === "--dir" || arg === "--tag" || arg === "--dev-date") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`[upload-release-r2] ${arg} requires a value`);
      if (options[arg.slice(2)] !== undefined) throw new Error(`[upload-release-r2] duplicate argument ${arg}`);
      options[arg.slice(2)] = value;
      index += 1;
    } else throw new Error(`[upload-release-r2] unknown argument ${JSON.stringify(arg)}`);
  }
  const modes = [options.tag, options["dev-date"], options["prune-dev"]].filter(Boolean).length;
  if (modes !== 1 || (options["check-dev"] && !options["dev-date"])) {
    throw new Error("[upload-release-r2] choose exactly one of --tag, --dev-date or --prune-dev");
  }
  const maintenance = options["check-dev"] || options["prune-dev"];
  if (maintenance ? options.dir || options.dryRun : !options.dir) {
    throw new Error("[upload-release-r2] --dir is required for uploads only");
  }
  return options;
}

function copy(aws, bucket, operation) {
  const result = aws([
    "copy-object", "--bucket", bucket, "--key", operation.key, "--copy-source", `${bucket}/${operation.from}`,
    "--metadata-directive", "REPLACE", "--content-type", operation.contentType,
    "--cache-control", operation.cacheControl, "--content-disposition", operation.contentDisposition,
  ]);
  if (result.status !== 0) throw new Error(`[upload-release-r2] copy-object ${operation.key} failed: ${result.stderr.trim()}`);
  console.log(`[upload-release-r2] copy ${operation.from} -> ${operation.key}`);
}

function r2Connection() {
  const missing = missingSecrets(process.env);
  if (missing.length > 0) {
    throw new Error(`${TAG} missing required secret(s): ${missing.join(", ")}`);
  }
  return { aws: awsRunner(process.env, TAG), bucket: process.env.R2_BUCKET.trim() };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const packageJson = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const dev = options["dev-date"] && {
    date: options["dev-date"], sha: process.env.GITHUB_SHA, run: Number(process.env.GITHUB_RUN_NUMBER),
  };
  if ((dev || options["prune-dev"]) && process.env.GITHUB_REF !== "refs/heads/main") {
    throw new Error(`${TAG} dev publication requires main`);
  }
  if (options["prune-dev"]) {
    const { aws, bucket } = r2Connection();
    pruneDevBuilds(aws, bucket, readDevLatest(aws, bucket));
    return;
  }
  if (options["check-dev"]) {
    const build = devBuild({ ...dev, version: packageJson.version });
    const { aws, bucket } = r2Connection();
    const publish = shouldPublishDevBuild(build, readDevLatest(aws, bucket));
    console.log(`build=${publish}`);
    if (publish) console.log(`version=${build.version}\ndate=${dev.date}`);
    return;
  }
  const dir = resolve(options.dir);
  const files = readdirSync(dir).filter((name) => statSync(join(dir, name)).isFile());
  const plan = planR2Upload({
    packageJson,
    tag: options.tag,
    dev,
    files,
    readFeed: (name) => readFileSync(join(dir, name), "utf8"),
  });

  if (options.dryRun) {
    const destination = plan.dev ? { dev: plan.dev } : { feedUrl: plan.channel.feedUrl };
    console.log(JSON.stringify({ ...destination, version: plan.version, operations: plan.operations }, null, 2));
    return;
  }

  const { aws, bucket } = r2Connection();
  if (plan.dev && !shouldPublishDevBuild(plan.dev, readDevLatest(aws, bucket))) {
    console.log(`${TAG} dev pointer already names this source or a newer run`);
    return;
  }
  if (!plan.dev) writeFileSync(join(dir, MAC_FEED_FILE), plan.macFeed, "utf8");
  for (const operation of plan.operations) {
    if (operation.action === "copy") copy(aws, bucket, operation);
    else if (operation.immutable) await putVersioned(aws, bucket, operation, join(dir, operation.source), TAG);
    else put(aws, bucket, operation, join(dir, operation.source), TAG);
  }
  if (plan.dev) {
    writeDevLatest(aws, bucket, plan.dev);
    console.log(`${TAG} ${plan.operations.length} installers and blockmaps published under ${plan.dev.prefix}`);
  } else {
    console.log(`${TAG} ${plan.operations.length} objects published; feed ${plan.channel.feedUrl}/latest.yml`);
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
