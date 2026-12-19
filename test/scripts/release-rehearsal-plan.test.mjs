import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";
import { repositoryIdentity } from "../../scripts/lib/repository-identity.mjs";
import { releaseInventory } from "../../scripts/lib/release-inventory.mjs";

const CLI = fileURLToPath(new URL("../../scripts/rehearse-release-cut.mjs", import.meta.url));
const ROOT = dirname(dirname(CLI));
const PACKAGE = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const WORKFLOW = parse(readFileSync(join(ROOT, ".github/workflows/build-installers.yml"), "utf8"));
const VERSION = `${BigInt(PACKAGE.version.split(".")[0]) + 1n}.0.0`;
const PROFILE = "public/unsigned";
const TAG = `v${VERSION}`;
const ARGS = ["--version", VERSION, "--profile", PROFILE];
const INVENTORY = releaseInventory({ packageJson: PACKAGE, workflow: WORKFLOW, version: VERSION, profile: PROFILE });
const SCHEMA = "schemas/plugin-host-protocol/5/protocol.schema.json";

function hash(bytes, algorithm = "sha256", encoding = "hex") {
  return createHash(algorithm).update(bytes).digest(encoding);
}

function run(args = ARGS, options = {}) {
  const { nodeArgs = [], ...spawnOptions } = options;
  return spawnSync(process.execPath, [...nodeArgs, CLI, ...args], { encoding: "utf8", ...spawnOptions });
}

function success(result) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function failure(result, pattern) {
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, pattern);
  assert.equal(result.stdout, "");
}

function asModule(source) {
  return `data:text/javascript,${encodeURIComponent(source)}`;
}

function directory(t) {
  const path = mkdtempSync(join(tmpdir(), "release-rehearsal-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function checksums(dir) {
  const data = INVENTORY.files.map((name) => `${hash(readFileSync(join(dir, name)))}  ${name}\n`).join("");
  writeFileSync(join(dir, INVENTORY.checksums), data);
}

function stage(t) {
  const dir = directory(t);
  for (const name of INVENTORY.files) {
    if (!Object.hasOwn(INVENTORY.feeds, name)) writeFileSync(join(dir, name), `artifact bytes: ${name}`);
  }
  // Mirror the published feed layout independently of the planner's rules.
  const feeds = {
    "latest.yml": ["windows-x64-setup.exe"],
    "latest-mac.yml": ["mac-arm64.zip", "mac-arm64.dmg"],
    "latest-linux.yml": ["linux-x86_64.AppImage", "linux-amd64.deb", "linux-x86_64.rpm"],
  };
  const stem = `${PACKAGE.build.productName}-${VERSION}-`;
  for (const [name, suffixes] of Object.entries(feeds)) {
    const references = suffixes.map((suffix) => {
      const url = stem + suffix;
      const bytes = readFileSync(join(dir, url));
      return `  - url: ${url}\n    sha512: ${hash(bytes, "sha512", "base64")}\n    size: ${bytes.length}\n`;
    });
    const primary = stem + suffixes[0];
    const primaryHash = hash(readFileSync(join(dir, primary)), "sha512", "base64");
    writeFileSync(join(dir, name), `version: ${VERSION}\nfiles:\n${references.join("")}path: ${primary}\nsha512: ${primaryHash}\n`);
  }
  checksums(dir);
  return dir;
}

function snapshot(dir) {
  return Object.fromEntries(readdirSync(dir).map((name) => [name, hash(readFileSync(join(dir, name)))]));
}

test("plans the exact public inventory and every stable object operation offline", () => {
  const result = success(run());
  assert.equal(result.tag, TAG);
  assert.equal(result.collisions.status, "unchecked");
  const stem = `${PACKAGE.build.productName}-${VERSION}-`;
  const installers = [
    "linux-amd64.deb", "linux-x86_64.AppImage", "linux-x86_64.rpm",
    "mac-arm64.dmg", "mac-arm64.zip", "win-x64.zip", "windows-x64-setup.exe",
  ];
  const blockmaps = ["mac-arm64.dmg.blockmap", "mac-arm64.zip.blockmap", "windows-x64-setup.exe.blockmap"];
  const feeds = ["latest.yml", "latest-mac.yml", "latest-linux.yml"];
  assert.deepEqual([...result.inventory.files].sort(), [...installers.concat(blockmaps).map((suffix) => stem + suffix), ...feeds].sort());
  assert.deepEqual(result.inventory.byPlatform.mac.installers, [`${stem}mac-arm64.dmg`, `${stem}mac-arm64.zip`]);
  assert.deepEqual(result.inventory.byPlatform.win.installers, [`${stem}windows-x64-setup.exe`, `${stem}win-x64.zip`]);
  assert.deepEqual(result.inventory.byPlatform.linux.installers, [`${stem}linux-x86_64.AppImage`, `${stem}linux-amd64.deb`, `${stem}linux-x86_64.rpm`]);
  assert.equal(result.inventory.checksums, "SHA256SUMS");
  assert.equal(Object.hasOwn(result.inventory, "macFeed"), false);
  const operations = result.inventory.r2.operations;
  assert.deepEqual(operations.map(({ key }) => key), [
    ...installers.concat(blockmaps).map((suffix) => `releases/${stem}${suffix}`),
    ...installers.map((suffix) => `latest/${suffix}`),
    ...feeds.map((name) => `releases/${name}`),
  ]);
  assert.deepEqual(operations.map(({ action, immutable }) => immutable ? "immutable" : action), [
    ...Array(10).fill("immutable"), ...Array(7).fill("copy"), ...Array(3).fill("put"),
  ]);
  assert.equal(result.draft.draft, true);
  assert.deepEqual(result.draft.assets.map(({ name }) => name), result.inventory.files);
  assert.ok(result.draft.body.length > 0);
  assert.equal(result.externalWrites.filter(({ key }) => key).length, operations.length);
  assert.ok(result.externalWrites.every(({ status, guard }) => status === "SKIPPED(dry-run)" && guard.length > 0));
});

test("uses the configured builder name and publisher prefixes", () => {
  const packageJson = structuredClone(PACKAGE);
  packageJson.build.dmg.artifactName = packageJson.build.dmg.artifactName.replace("mac-", "mac-test-");
  packageJson.build.publish[0].url = "https://downloads.example.invalid/versioned";
  const changed = releaseInventory({ packageJson, workflow: WORKFLOW, version: VERSION, profile: PROFILE });
  const name = `${PACKAGE.build.productName}-${VERSION}-mac-test-arm64.dmg`;
  assert.ok(changed.byPlatform.mac.installers.includes(name));
  assert.ok(changed.r2.operations.some(({ key }) => key === `versioned/${name}`));
});

test("uses the configured target list for installers, blockmaps and upload operations", () => {
  const packageJson = structuredClone(PACKAGE);
  packageJson.build.mac.target = ["zip"];
  const changed = releaseInventory({ packageJson, workflow: WORKFLOW, version: VERSION, profile: PROFILE });
  const [dmg, zip] = INVENTORY.byPlatform.mac.installers;
  assert.deepEqual(changed.byPlatform.mac.installers, [zip]);
  assert.deepEqual(changed.byPlatform.mac.blockmaps, [`${zip}.blockmap`]);
  assert.deepEqual(changed.feeds["latest-mac.yml"], { primary: zip, updates: [zip] });
  assert.deepEqual(changed.files, INVENTORY.files.filter((name) => name !== dmg && name !== `${dmg}.blockmap`));
  assert.equal(changed.r2.operations.length, INVENTORY.r2.operations.length - 3);
  assert.ok(changed.r2.operations.every(({ key }) => !key.endsWith(".dmg") && !key.endsWith(".dmg.blockmap")));
});

test("rejects malformed, older and non-increasing versions and unsupported profiles or switches", () => {
  for (const invalid of ["v1.0.0", "01.0.0", "1.0", "1.0.0-rc.1", "1.0.0+build", "1.0.0\n", "1.0.0/../x"]) {
    failure(run(["--version", invalid, "--profile", PROFILE]), /must be X\.Y\.Z/u);
  }
  failure(run(["--version", PACKAGE.version, "--profile", PROFILE]), /must be greater/u);
  failure(run(["--version", "0.0.0", "--profile", PROFILE]), /must be greater/u);
  failure(run(["--version", VERSION, "--profile", "public/signed"]), /Unsupported release profile/u);
  failure(run(["--version", VERSION]), /Expected --version/u);
  failure(run([...ARGS, "--publish", "true"]), /Invalid or duplicate option/u);
  failure(run([...ARGS, "--version", VERSION]), /Invalid or duplicate option/u);
});

test("enforces the builder semver bound only for the rehearsal entry point", (t) => {
  const version = "9007199254740992.0.0";
  failure(run(["--version", version, "--profile", PROFILE]), /exceeds the builder's semver bounds/u);
  const withinBound = "9007199254740991.0.0";
  assert.equal(success(run(["--version", withinBound, "--profile", PROFILE])).tag, `v${withinBound}`);

  const dir = directory(t);
  const script = "scripts/release-profile.mjs";
  mkdirSync(join(dir, "scripts"));
  writeFileSync(join(dir, script), readFileSync(join(ROOT, script)));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ ...PACKAGE, version }));
  const result = spawnSync(process.execPath, [
    join(dir, script), "--event-name", "push", "--ref-name", `v${version}`, "--source-sha", "1".repeat(40),
  ], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "[release-profile] distribution=public signing=unsigned");
});

test("links the version patch to the receipt and rejects mismatches", (t) => {
  const { bump, draft } = success(run());
  assert.equal(bump.receipt.patchSha256, hash(bump.patch));
  const head = spawnSync("git", ["-C", ROOT, "rev-parse", "HEAD"], { encoding: "utf8" });
  assert.equal(head.status, 0, head.stderr);
  assert.equal(bump.receipt.baseSha, head.stdout.trim());
  assert.deepEqual(draft.target, { baseSha: bump.receipt.baseSha, patchSha256: bump.receipt.patchSha256 });
  const dir = directory(t);
  mkdirSync(dirname(join(dir, SCHEMA)), { recursive: true });
  for (const name of ["package.json", SCHEMA]) writeFileSync(join(dir, name), readFileSync(join(ROOT, name)));
  const applied = spawnSync("git", ["-C", dir, "apply", "-"], { input: bump.patch, encoding: "utf8" });
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version, VERSION);
  const schema = JSON.parse(readFileSync(join(dir, SCHEMA), "utf8"));
  assert.ok(schema.$id.endsWith(`/${TAG}/protocol.schema.json`));
  assert.ok(schema.description.includes(` from Ave ${VERSION};`));

  const receipt = join(dir, "receipt.json");
  writeFileSync(receipt, JSON.stringify(bump.receipt));
  success(run([...ARGS, "--receipt", receipt]));
  for (const override of [{ patchSha256: "0".repeat(64) }, { candidate: "2.3.4" }, { baseSha: "0".repeat(40) }, { baseSha: undefined }]) {
    writeFileSync(receipt, JSON.stringify({ ...bump.receipt, ...override }));
    failure(run([...ARGS, "--receipt", receipt]), /Version patch receipt mismatch/u);
  }
});

test("evaluates exact collision observations and refuses collisions and inconclusive responses", (t) => {
  const path = join(directory(t), "collisions.json");
  const repository = repositoryIdentity(PACKAGE).slug;
  const observations = { repository, tag: TAG, tagRef: 404, releaseByTag: 404 };
  const check = (override) => {
    writeFileSync(path, JSON.stringify({ ...observations, ...override }));
    return run([...ARGS, "--collisions", path]);
  };
  const { collisions } = success(check({}));
  assert.equal(collisions.status, "inconclusive");
  assert.equal(collisions.draftVisibility, "inconclusive");
  assert.equal(collisions.tagRef, 404);
  assert.equal(collisions.releaseByTag, 404);
  assert.match(collisions.reason, /untagged draft/u);
  assert.deepEqual(collisions.requests.map(({ method, path }) => `${method} ${path}`), [
    `GET /repos/${repository}/git/ref/tags/${TAG}`, `GET /repos/${repository}/releases/tags/${TAG}`,
  ]);
  failure(check({ tagRef: 200 }), /Release collision.*tagRef/u);
  failure(check({ releaseByTag: 200 }), /Release collision.*releaseByTag/u);
  failure(check({ releaseByTag: 403 }), /inconclusive/u);
  failure(check({ tagRef: 500 }), /inconclusive/u);
  failure(check({ tagRef: undefined }), /inconclusive/u);
  failure(check({ tag: "v0.0.0" }), /must identify/u);
  failure(check({ repository: "example/other" }), /must identify/u);
});

test("accepts the published feed layout and preserves staged bytes", (t) => {
  const dir = stage(t);
  const before = snapshot(dir);
  const result = success(run([...ARGS, "--dir", dir], {
    cwd: dir, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  }));
  assert.deepEqual(snapshot(dir), before);
  assert.deepEqual(result.inventory.r2.operations, INVENTORY.r2.operations);
  assert.match(result.inventory.macFeed, /\nminimumSystemVersion: 24\.0\.0\n$/u);
  assert.ok(!readFileSync(join(dir, "latest-mac.yml"), "utf8").includes("minimumSystemVersion"));
  assert.deepEqual(Object.fromEntries(result.draft.assets.map(({ name, sha256 }) => [name, sha256])),
    Object.fromEntries(INVENTORY.files.map((name) => [name, before[name]])));
});

test("rejects an unknown Linux reference after accepting the DEB", (t) => {
  const dir = stage(t);
  const path = join(dir, "latest-linux.yml");
  const unknown = `${PACKAGE.build.productName}-${VERSION}-unknown.rpm`;
  const feed = readFileSync(path, "utf8");
  writeFileSync(path, feed.replace(`${PACKAGE.build.productName}-${VERSION}-linux-x86_64.rpm`, unknown));
  checksums(dir);
  const result = run([...ARGS, "--dir", dir]);
  failure(result, /Unexpected or duplicate update reference in latest-linux\.yml/u);
  assert.ok(result.stderr.includes(JSON.stringify(unknown)), result.stderr);
});

test("rejects a duplicate Linux reference after accepting the DEB and RPM", (t) => {
  const dir = stage(t);
  const path = join(dir, "latest-linux.yml");
  const feed = parse(readFileSync(path, "utf8"));
  feed.files.push({ ...feed.files[0] });
  writeFileSync(path, stringify(feed));
  checksums(dir);
  const result = run([...ARGS, "--dir", dir]);
  failure(result, /Unexpected or duplicate update reference in latest-linux\.yml/u);
  assert.ok(result.stderr.includes(JSON.stringify(INVENTORY.byPlatform.linux.installers[0])), result.stderr);
});

test("preserves the publisher's feed bytes and rejects quoted, conflicting and duplicate floor keys", (t) => {
  const dir = stage(t);
  const path = join(dir, "latest-mac.yml");
  const original = readFileSync(path, "utf8");
  const args = [...ARGS, "--dir", dir];
  const input = `${original}releaseDate: '2026-10-14T00:00:00.000Z'\n`;
  writeFileSync(path, input);
  checksums(dir);
  const { inventory } = success(run(args));
  assert.equal(inventory.macFeed, `${input}minimumSystemVersion: 24.0.0\n`);
  assert.equal(readFileSync(path, "utf8"), input);
  for (const key of ['"minimumSystemVersion"', "'minimumSystemVersion'", '"minimumSystem\\u0056ersion"']) {
    for (const floor of ["23.0.0", "24.0.0"]) {
      writeFileSync(path, `${original}${key}: "${floor}"\n`);
      checksums(dir);
      failure(run(args), /keys must be unique/u);
    }
  }
  for (const floor of ["23.0.0", "24.0.0"]) {
    writeFileSync(path, `${original}minimum-system-version: ${floor}\n`);
    checksums(dir);
    failure(run(args), /must contain one minimumSystemVersion/u);
  }
  writeFileSync(path, `${original}minimumSystemVersion: 24.0.0\n"minimumSystemVersion": 24.0.0\n`);
  checksums(dir);
  failure(run(args), /keys must be unique/u);
});

test("rejects staged feeds with an incorrect Darwin floor", (t) => {
  const dir = stage(t);
  const path = join(dir, "latest-mac.yml");
  const original = readFileSync(path, "utf8");
  const args = [...ARGS, "--dir", dir];

  writeFileSync(path, `${original}minimumSystemVersion: 24.0.0\n  extra\n`);
  checksums(dir);
  failure(run(args), /minimumSystemVersion must equal 24\.0\.0/u);

  writeFileSync(path, `${original}minimumSystemVersion: 23.0.0\n`);
  checksums(dir);
  failure(run(args), /must contain one minimumSystemVersion: 24\.0\.0 field/u);
});

test("runs only version and fixed object reads through the isolated Git process", () => {
  const preload = asModule(`
    import assert from "node:assert/strict";
    import childProcess from "node:child_process";
    import { isAbsolute, sep } from "node:path";
    const execFileSync = childProcess.execFileSync;
    const expected = [
      ["--version"],
      ["rev-parse", "--verify", "HEAD^{commit}"],
      ["cat-file", "blob", "package.json"],
      ["cat-file", "blob", ".github/workflows/build-installers.yml"],
      ["cat-file", "blob", ${JSON.stringify(SCHEMA)}],
      ["cat-file", "blob", ".github/release-bodies/public-unsigned.md"],
    ];
    let resolvedGit;
    let baseSha;
    childProcess.execFileSync = (git, args, options) => {
      assert.ok(isAbsolute(git));
      resolvedGit ??= git;
      assert.equal(git, resolvedGit);
      assert.deepEqual(options.env, {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
        GIT_TRACE2: "0", GIT_TRACE2_EVENT: "0", GIT_TRACE2_PERF: "0", GIT_TRACE: "0",
        GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0",
      });
      const next = expected.shift();
      assert.ok(next, "Unexpected Git invocation");
      if (next[0] === "--version") assert.deepEqual(args, next);
      else {
        if (next[0] === "cat-file") next[2] = baseSha + ":" + next[2];
        assert.deepEqual(args, ["--no-replace-objects", "--no-lazy-fetch", "-C", ${JSON.stringify(ROOT)} + sep, ...next]);
      }
      const output = execFileSync(git, args, options);
      if (next[0] === "rev-parse") baseSha = output.trim();
      return output;
    };
    process.on("exit", () => assert.deepEqual(expected, []));
  `);
  const { draft } = success(run(ARGS, {
    nodeArgs: ["--import", preload],
    env: {
      ...process.env, GIT_TRACE2: "1", GIT_TRACE2_EVENT: "1", GIT_TRACE2_PERF: "1", GIT_TRACE: "1",
      GIT_CONFIG_NOSYSTEM: "0", GIT_CONFIG_COUNT: "1", GIT_CONFIG_GLOBAL: "ignored",
      GIT_NO_LAZY_FETCH: "0", GIT_TERMINAL_PROMPT: "1",
    },
  }));
  assert.equal(draft.tag, TAG);
});

test("refuses an older Git before any repository read", () => {
  const preload = asModule(`
    import assert from "node:assert/strict";
    import childProcess from "node:child_process";
    let calls = 0;
    childProcess.execFileSync = (_git, args) => {
      assert.equal(++calls, 1);
      assert.deepEqual(args, ["--version"]);
      return "git version 2.44.9\\n";
    };
    process.on("exit", () => assert.equal(calls, 1));
  `);
  failure(run(ARGS, { nodeArgs: ["--import", preload] }),
    /require Git 2\.45 or newer with GIT_NO_LAZY_FETCH support.*2\.44\.9/u);
});

test("rejects missing, extra and non-file staged entries", (t) => {
  const dir = stage(t);
  const name = INVENTORY.files[0];
  const path = join(dir, name);
  const bytes = readFileSync(path);
  rmSync(path);
  failure(run([...ARGS, "--dir", dir]), /Staging inventory mismatch.*missing/u);
  writeFileSync(path, bytes);
  mkdirSync(join(dir, "subdirectory"));
  failure(run([...ARGS, "--dir", dir]), /unexpected: subdirectory/u);
  rmSync(join(dir, "subdirectory"), { recursive: true });
  if (process.platform !== "win32") {
    rmSync(path);
    symlinkSync(INVENTORY.files[1], path);
    failure(run([...ARGS, "--dir", dir]), /Staging inventory mismatch/u);
  }
});

test("rejects corrupted artifacts, duplicate checksums, cross-platform and wrong-version feeds", (t) => {
  const dir = stage(t);
  const installer = join(dir, INVENTORY.files[0]);
  const bytes = readFileSync(installer);
  writeFileSync(installer, "corruption");
  failure(run([...ARGS, "--dir", dir]), /SHA-256 checksum mismatch/u);
  writeFileSync(installer, bytes);

  const manifest = join(dir, INVENTORY.checksums);
  const receipt = readFileSync(manifest, "utf8");
  writeFileSync(manifest, receipt + receipt);
  failure(run([...ARGS, "--dir", dir]), /Invalid checksum manifest entry/u);
  writeFileSync(manifest, receipt);

  const feed = join(dir, "latest-mac.yml");
  const original = readFileSync(feed, "utf8");
  const invalid = [
    [original.replace(`version: ${VERSION}`, "version: 0.0.1"), /Invalid update metadata/u],
    [original.replace(INVENTORY.byPlatform.mac.installers[0], INVENTORY.byPlatform.win.installers[0]), /Unexpected or duplicate update reference/u],
    [original.replace(/sha512: .+/u, "sha512: wrong"), /Update checksum or size mismatch/u],
    [`${original}minimumSystemVersion: 23.0.0\n`, /must contain one minimumSystemVersion/u],
  ];
  for (const [text, pattern] of invalid) {
    writeFileSync(feed, text);
    checksums(dir);
    failure(run([...ARGS, "--dir", dir]), pattern);
  }
});

test("offline tripwires fail before HTTP, SDK and command execution", () => {
  const cli = new URL("../../scripts/rehearse-release-cut.mjs", import.meta.url);
  for (const [expression, operation] of [
    ['await fetch("https://example.invalid")', "fetch"],
    ['(await import("node:https")).get("https://example.invalid")', "https.get"],
    ['await import("@aws-sdk/client-s3")', "AWS SDK import"],
    ['(await import("node:module")).createRequire(process.cwd() + "/fixture.js")("aws-sdk")', "AWS SDK import"],
    ['(await import("node:child_process")).spawnSync("git", ["push"])', "child_process.spawnSync"],
    ['(await import("node:child_process")).execFileSync("gh", ["release", "create"])', "child_process.execFileSync"],
    ['(await import("node:child_process")).spawnSync("aws", ["s3api", "put-object"])', "child_process.spawnSync"],
  ]) {
    const code = `import { installOfflineTripwires } from ${JSON.stringify(cli.href)}; installOfflineTripwires(); ${expression};`;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8" });
    failure(result, new RegExp(`offline tripwire blocked ${operation.replaceAll(".", "\\.")}`, "u"));
  }
});

test("the CLI installs the offline tripwires before loading its planner", () => {
  const probe = asModule('await fetch("https://example.invalid");');
  const loader = asModule(`
    export function resolve(specifier, context, next) {
      if (specifier === "./lib/release-inventory.mjs") {
        return { url: ${JSON.stringify(probe)}, shortCircuit: true };
      }
      return next(specifier, context);
    }
  `);
  const preload = asModule(`
    import { register } from "node:module";
    globalThis.fetch = () => { throw new Error("Inert effect sentinel reached"); };
    register(${JSON.stringify(loader)});
  `);
  const result = run(ARGS, { nodeArgs: ["--import", preload] });
  failure(result, /offline tripwire blocked fetch/u);
});
