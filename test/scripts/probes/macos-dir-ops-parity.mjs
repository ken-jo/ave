// Run on arm64 macOS after building the Rust helper and its fixtures:
// TMPDIR=/absolute/path/to/ctmp node test/scripts/probes/macos-dir-ops-parity.mjs [other-volume-directory]
// The repository must contain the pinned baseline commit. The oracle is extracted and built only in scratch.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MACOS_DIR_OPS_TEST_BUILDS, macosDirOpsOutput } from "../../../scripts/build-macos-dir-ops.mjs";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const BASELINE = "53fd6d7eef091dcdeb2e089d0f7d93837aa3efb8";
const BASELINE_DEFINES = {
  "short-writes": ["WRITE_LIMIT=4093"],
  "swap-rollback": ["SWAP_COMMIT", "SWAP_ROLLBACK"],
};
const HIDDEN = `.${"1".repeat(32)}.removing`;
const RECORD = `${"2".repeat(32)}.cleanup.json`;
const PAYLOAD = Buffer.from('{"legacy":"exact bytes","version":1}\n');
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const token = path => {
  const { dev, ino, birthtimeNs } = lstatSync(path, { bigint: true });
  return `${dev}:${ino}:birth:${birthtimeNs}`;
};

function fingerprint(path) {
  const bytes = readFileSync(path);
  const { size, mtimeNs } = statSync(path, { bigint: true });
  return `${size}:${mtimeNs}:${sha(bytes.subarray(0, 65536))}:${sha(bytes.subarray(-65536))}`;
}

function assertReceipt(line, frame, identity) {
  assert.equal(line, `${frame} ${identity}`, `${frame} receipt must identify the observed entry`);
}

function checkReceipts(f, argv, options, stdout, observed) {
  for (const line of stdout.trimEnd().split("\n")) {
    const [frame] = line.split(" ");
    switch (frame) {
      case "stamp":
        assertReceipt(line, frame, token(join(observed.from, options.stampName ?? argv[4])));
        break;
      case "target-id":
        assertReceipt(line, frame, observed.target);
        break;
      case "writing":
      case "copy-id":
        assertReceipt(line, frame, observed.writer);
        break;
      case "published":
        assertReceipt(line, frame, token(f.target));
        if (observed.writer !== undefined) {
          assert.equal(token(f.target).split(":birth:")[0], observed.writer.split(":birth:")[0]);
        }
        break;
      case "written":
        assertReceipt(line, frame, token(f.record));
        break;
      case "record":
        assertReceipt(line, frame, argv[0] === "--dir-sweep-record" ? observed.record : PAYLOAD.toString("hex"));
        break;
      default: {
        const left = /(?:^| )left (\S+) (\S+) (?:mismatch|remove-failed) (\S+)(?: part-left)?$/u.exec(line);
        if (!left) {
          assert.doesNotMatch(line, /\d+:\d+:birth:\d+/u, "unverified identity in protocol output");
          break;
        }
        const [, name, held, snapshot] = left;
        const folder = argv[0] === "--dir-copy" ? f.to : f.from;
        const expected = frame === "target-left" ? observed.target : observed.writer ?? observed.source;
        assert.equal(held, expected, "left receipt must identify the held entry");
        if (snapshot !== "-") {
          const path = join(folder, name);
          assert.equal(snapshot, `${token(path)}/${fingerprint(path)}`, "left snapshot must identify the named entry");
        }
      }
    }
  }
  if (options.stampName) assert.match(stdout, /\nstamp /u);
  if (options.stampAbsent) assert.equal(stdout, "ready\nabsent\n");
}

export function checkReceiptVerifier(scratch) {
  const f = makeFixture(scratch, { replace: true, record: true });
  writeFileSync(f.part, readFileSync(f.staged));
  const twin = join(f.to, "same-bytes");
  writeFileSync(twin, readFileSync(f.part));
  assert.deepEqual(readFileSync(twin), readFileSync(f.part));
  const correct = `ready\nwriting ${token(f.part)}\ncopy-id ${token(f.part)}\ncopied\n`;
  const wrong = correct.replaceAll(token(f.part), token(twin));
  assert.notEqual(token(f.part), token(twin));
  const fixture = { ...f, part: undefined };
  assert.equal(identityNormalizer(fixture)(correct), identityNormalizer(fixture)(wrong));
  const observed = { writer: token(f.part) };
  checkReceipts(f, args.copy(f), {}, correct, observed);
  assert.throws(() => checkReceipts(f, args.copy(f), {}, wrong, observed), /writing receipt must identify/u);
}

function hold(dir) {
  const { dev, ino } = statSync(dir, { bigint: true });
  return [dir, String(dev), String(ino)];
}

function tree(dir) {
  return readdirSync(dir).sort().map(name => {
    const path = join(dir, name);
    const info = lstatSync(path);
    const mode = info.mode & 0o7777;
    if (info.isDirectory()) return [name, mode, tree(path)];
    if (info.isSymbolicLink()) return [name, mode, "link", readlinkSync(path)];
    return [name, mode, info.size, sha(readFileSync(path))];
  });
}

function identityNormalizer(fixture) {
  const seen = new Map();
  for (const [label, path] of Object.entries(fixture)) {
    if (typeof path !== "string") continue;
    try {
      if (lstatSync(path).isFile()) seen.set(token(path), label);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  let next = 0;
  const ids = /\d+:\d+:birth:\d+/gu;
  return stdout => stdout.replace(ids, value => {
    if (!seen.has(value)) seen.set(value, `new${++next}`);
    return `<${seen.get(value)}>`;
    // A new temporary file's allocated mtime may differ. Preserve the size and both digest bytes.
  }).replace(/(<new\d+>\/\d+:)\d+(?=:[a-f0-9]{64}:)/gu, "$1<mtime>")
    .replace(/(<(?:staged|target)>\/\d+:)\d+(?=:[a-f0-9]{64}:)/gu, "$1<mtime>")
    .replace(/( left )\.(?!11111111111111111111111111111111\.removing)[0-9a-f]{32}\.removing/gu, "$1<random-hidden>");
}

// Let each protocol phase run only when its preceding frame has arrived.
function run(exe, args, { respond, brokenOutput, neverReady } = {}) {
  return new Promise((resolveRun, reject) => {
    // Pass the final operand as POSIX bytes, without decoding it in the launcher.
    const raw = args.at(-1)?.startsWith("<raw:") ? args.at(-1).slice(5, -1) : null;
    const command = raw === null ? exe : "/bin/sh";
    const operands = raw === null ? args
      : ["-c", 'raw=$1; shift; exec "$@" "$(printf "%b" "$raw")"', "parity", raw, exe, ...args.slice(0, -1)];
    const child = spawn(command, operands);
    const stdout = [];
    const stderr = [];
    let cursor = "";
    let timeout;
    let fault;
    const finish = result => {
      clearTimeout(timeout);
      if (fault) reject(fault);
      else resolveRun(result);
    };
    const stop = () => child.kill("SIGKILL");
    function frame(line) {
      if (line === "ready" || line === "copied" || line.startsWith("record ")) {
        if (line.startsWith("record ") && !line.includes(":birth:")) return;
        const answer = respond ? respond(line, child) : "c";
        if (answer === "kill") stop();
        else if (answer === "eof") child.stdin.end();
        else if (answer !== undefined) child.stdin.write(answer);
      }
    }
    child.stdin.on("error", error => {
      if (error.code !== "EPIPE" && error.code !== "ERR_STREAM_DESTROYED") fault = error;
    });
    child.stdout.on("data", data => {
      stdout.push(data);
      cursor += data.toString("latin1");
      const lines = cursor.split("\n");
      cursor = lines.pop();
      try {
        for (const line of lines) frame(line);
      } catch (error) {
        fault = error;
        stop();
      }
    });
    child.stderr.on("data", data => stderr.push(data));
    child.on("error", error => { fault = error; });
    child.on("close", (status, signal) => finish({
      status, signal, stdout: Buffer.concat(stdout).toString("latin1"), stderr: Buffer.concat(stderr).toString("latin1"),
    }));
    timeout = setTimeout(() => {
      if (!neverReady) fault = new Error(`Helper hung: ${args[0]}`);
      stop();
    }, neverReady ? 750 : 8000);
    if (brokenOutput) {
      child.stdout.destroy();
      child.stdin.end();
    }
  });
}

export function buildOracle(scratch, modes) {
  const source = join(scratch, "oracle.c");
  writeFileSync(source, execFileSync("git", ["-C", ROOT, "show", `${BASELINE}:native/macos-dir-ops/dir-ops.c`]));
  return new Map(modes.map(feature => {
    const oracle = join(scratch, feature ?? "oracle");
    const defines = feature === null ? [] : BASELINE_DEFINES[feature] ?? [feature.replaceAll("-", "_").toUpperCase()];
    execFileSync("/usr/bin/xcrun", ["--sdk", "macosx", "clang", "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror",
      "-mmacosx-version-min=15.0", "-arch", "arm64", ...defines.map(value => `-DAVE_DIR_OPS_TEST_${value}`), "-o", oracle, source]);
    return [feature, oracle];
  }));
}

function makeFixture(scratch, options) {
  const root = mkdtempSync(join(scratch, "case-"));
  const from = join(root, "from");
  const to = options.other ? mkdtempSync(join(options.other, "ave-dir-ops-parity-")) : join(root, "to");
  mkdirSync(from);
  if (!options.other) mkdirSync(to);
  const staged = join(from, "staged");
  const target = join(to, "target");
  const part = join(to, "copy.part");
  const record = join(from, RECORD);
  const hidden = join(to, HIDDEN);
  writeFileSync(staged, options.large ? Buffer.alloc(2 * 1024 * 1024 + 13, 91) : "source data", { mode: 0o640 });
  if (options.replace) writeFileSync(target, "old data", { mode: 0o604 });
  if (options.record) writeFileSync(record, PAYLOAD, { mode: 0o600 });
  return { root, from, to, staged, target, part, record, hidden };
}

const args = {
  stamp: f => ["--dir-stamp", ...hold(f.from), "staged"],
  rename: f => ["--dir-rename", ...hold(f.from), "staged", ...hold(f.to), "target", "--expect", token(f.staged)],
  copy: f => ["--dir-copy", ...hold(f.from), "staged", ...hold(f.to), "target", "copy.part", HIDDEN],
  remove: f => ["--dir-remove", ...hold(f.from), "staged", "--expect", token(f.staged)],
  sweep: f => ["--dir-sweep", ...hold(f.from), "--keep-records"],
  list: f => ["--dir-list-records", ...hold(f.from)],
  read: f => ["--dir-read", ...hold(f.from), RECORD, "8192"],
  write: f => ["--dir-write-record", ...hold(f.from), RECORD, PAYLOAD.toString("hex")],
  sweepRecord: f => ["--dir-sweep-record", ...hold(f.from), RECORD, "8192"],
  removeRecord: f => ["--dir-remove-record", ...hold(f.from), RECORD, "--expect", token(f.record),
    "--length", String(PAYLOAD.length), "--digest", sha(PAYLOAD)],
  removeId: f => ["--dir-remove-id", ...hold(f.from), "staged", "--expect", token(f.staged), "--content", fingerprint(f.staged)],
  restore: f => ["--dir-restore", ...hold(f.from), "staged", "restored.part", "--expect", token(f.staged), "--content", fingerprint(f.staged)],
  restoreTarget: f => ["--dir-restore-target", ...hold(f.to), HIDDEN, "target", "--expect", token(f.hidden), "--content", fingerprint(f.hidden)],
};

const cases = [
  ["usage with no mode", () => []],
  ["unknown mode", () => ["--dir-unknown"]],
  ["usage with missing operands", () => ["--dir-copy"]],
  ["stamp", args.stamp],
  ["Unicode name", f => { renameSync(f.staged, join(f.from, "résumé")); return [...args.stamp(f).slice(0, -1), "résumé"]; }, { stampName: "résumé" }],
  ["raw bytes name an existing Unicode file", f => {
    renameSync(f.staged, join(f.from, "é"));
    writeFileSync(join(f.from, "�"), "different file");
    return [...args.stamp(f).slice(0, -1), "<raw:\\0303\\0251>"];
  }, { stampName: "é" }],
  ["invalid bytes do not name the replacement character", f => {
    writeFileSync(join(f.from, "�"), "different file");
    return [...args.stamp(f).slice(0, -1), "<raw:\\0377>"];
  }, { stampAbsent: true }],
  ["name with separator", f => [...args.stamp(f).slice(0, -1), "a/b"]],
  ["name over byte limit", f => [...args.stamp(f).slice(0, -1), "é".repeat(128)]],
  ["directory identity mismatch", f => args.stamp(f).map((value, index) => index === 3 ? "0" : value)],
  ["directory symlink", f => { const a = args.stamp(f); symlinkSync("from", join(f.root, "link")); a[1] = join(f.root, "link"); return a; }],
  ["absolute directory required", f => args.stamp(f).map((value, index) => index === 1 ? "from" : value)],
  ["directory is held across a path replacement", args.stamp, { respond: f => () => {
    renameSync(f.from, join(f.root, "held"));
    mkdirSync(f.from);
    writeFileSync(f.staged, "substitute");
    return "c";
  }, stampFolder: "held" }],
  ["rename vacant", args.rename],
  ["rename reports replacement", args.rename, { replace: true }],
  ["rename refuses replaced source", args.rename, { respond: f => () => {
    renameSync(f.staged, join(f.from, "saved"));
    writeFileSync(f.staged, "substitute");
    return "c";
  } }],
  ["rename refuses target symlink", f => { symlinkSync("../from/staged", f.target); return args.rename(f); }],
  ["rename refuses duplicate option", f => args.rename(f).concat("--expect", token(f.staged))],
  ["rename refuses malformed identity", f => args.rename(f).slice(0, -1).concat("1:2:birth:01")],
  ["remove existing", args.remove],
  ["remove absent", f => { const a = args.remove(f); rmSync(f.staged); return a; }],
  ["remove refuses directory with failure frame", f => { const a = args.remove(f); rmSync(f.staged); mkdirSync(f.staged); return a; }],
  ["remove by token and fingerprint", args.removeId],
  ["remove by token with wrong fingerprint", f => args.removeId(f).slice(0, -1).concat(`0:0:${"0".repeat(64)}:${"0".repeat(64)}`)],
  ["sweep regular files and links, keep directories and records", f => {
    mkdirSync(join(f.from, "nested")); writeFileSync(join(f.from, "nested", "keep"), "keep");
    symlinkSync("nested", join(f.from, "link")); return args.sweep(f);
  }, { record: true }],
  ["list existing record", args.list, { record: true }],
  ["read record bytes", args.read, { record: true }],
  ["read record too large", f => args.read(f).slice(0, -1).concat("1"), { record: true }],
  ["write journal bytes", args.write],
  ["write journal exclusively", args.write, { record: true }],
  ["remove journal with digest", args.removeRecord, { record: true }],
  ["keep journal with wrong digest", f => args.removeRecord(f).slice(0, -1).concat("0".repeat(64)), { record: true }],
  ["sweep journal with acknowledgement", args.sweepRecord, { record: true }],
  ["sweep journal owner EOF after read", args.sweepRecord, { record: true, respond: () => line => line === "ready" ? "c" : "eof" }],
  ["sweep journal with replaced entry", args.sweepRecord, { record: true, respond: f => line => {
    if (line !== "ready") { renameSync(f.record, join(f.from, "saved")); writeFileSync(f.record, PAYLOAD); }
    return "c";
  } }],
  ["restore partial", args.restore],
  ["restore with existing part", f => { writeFileSync(join(f.from, "restored.part"), "occupied"); return args.restore(f); }],
  ["restore prior target", f => { renameSync(f.staged, f.hidden); return args.restoreTarget(f); }],
  ["retire prior target after writer commit", f => {
    renameSync(f.staged, f.hidden); return args.restoreTarget(f).concat("--writer", token(f.target));
  }, { replace: true }],
  ["retire prior target after renamed writer commit", f => {
    renameSync(f.staged, f.hidden); return args.restoreTarget(f).concat("--renamed-writer", token(f.target));
  }, { replace: true }],
  ["keep prior target if other file occupies name", f => { renameSync(f.staged, f.hidden); return args.restoreTarget(f); }, { replace: true }],
  ["copy source missing", f => { rmSync(f.staged); return args.copy(f); }],
  ["copy vacant with multiple progress frames", args.copy, { large: true }],
  ["copy replaces existing target", args.copy, { replace: true }],
  ["copy refuses pre-existing part", f => { writeFileSync(f.part, "occupied"); return args.copy(f); }],
  ["copy owner EOF before creation", args.copy, { respond: () => () => "eof" }],
  ["copy owner EOF before commit", args.copy, { replace: true, respond: () => line => line === "ready" ? "c" : "eof" }],
  ["copy owner cancels after sync", args.copy, { replace: true, respond: () => line => line === "ready" ? "c" : "x" }],
  ["copy owner EOF immediately after commit permission", args.copy, { replace: true, respond: () => (line, child) => {
    if (line === "copied") { child.stdin.end("c"); return undefined; }
    return "c";
  } }],
  ["copy refuses part replaced at commit", args.copy, { respond: f => line => {
    if (line === "copied") { renameSync(f.part, join(f.to, "saved")); writeFileSync(f.part, "foreign"); }
    return "c";
  } }],
  ["copy refuses target replaced at commit", args.copy, { replace: true, respond: f => line => {
    if (line === "copied") { renameSync(f.target, join(f.to, "saved")); writeFileSync(f.target, "foreign"); }
    return "c";
  } }],
  ["copy abrupt stop leaves only its recoverable part", args.copy, { respond: () => line => line === "ready" ? "c" : "kill" }],
  ["broken stdout and owner EOF", args.copy, { brokenOutput: true }],
  ["broken stdout after commit permission", args.copy, { replace: true, respond: () => (line, child) => {
    if (line !== "copied") return "c";
    child.stdout.destroy();
    child.stdin.end("c");
    return undefined;
  } }],
  ["short writes", args.copy, { feature: "short-writes", large: true }],
  // A zero-write copy removes its writer before the parent can observe it.
  // Staging covers that copy failure. Here the failed journal write exercises the same fault.
  ["stalled journal write", args.write, { feature: "stalled-writes" }],
  ["never ready", args.copy, { feature: "never-ready", neverReady: true }],
  ["ignore owner EOF then forced termination", args.copy, { feature: "ignores-eof", respond: () => (line, child) => {
    if (line === "ready") return "c";
    child.stdin.end();
    setTimeout(() => child.kill("SIGKILL"), 100);
    return undefined;
  } }],
  // The baseline selects a separate image, but its reused-file-id define has no native instrumentation.
  ["reused-file-id fixture build", args.copy, { feature: "reused-file-id", replace: true }],
  ["substituted restored part", args.restore, { feature: "swap-restored" }],
  ["unconfirmed copy rollback", args.copy, { feature: "swap-rollback" }],
  ["substituted commit part", args.copy, { feature: "swap-commit" }],
  ["failed restore with substituted part", args.restore, { feature: "fail-restored" }],
  ["commit failure restores old target", args.copy, { feature: "copy-commit-failure", replace: true }],
  ["commit and restore failure preserve old target receipt", args.copy, { feature: "copy-restore-failure", replace: true }],
  ["copy finds occupied target while old target is held", args.copy, { feature: "copy-occupied", replace: true }],
  ["unknown volume capability", args.copy, { feature: "volume-unknown" }],
];

async function compare(scratch, oracles, prepare, options) {
  const results = [];
  for (const baseline of [true, false]) {
    const f = makeFixture(scratch, options);
    try {
      const argv = prepare(f);
      const normalize = identityNormalizer(f);
      const executable = baseline ? oracles.get(options.feature ?? null)
        : macosDirOpsOutput(ROOT, "arm64", options.feature && `ave-dir-ops-${options.feature}`);
      const observed = {
        from: options.stampFolder ? join(f.root, options.stampFolder) : f.from,
        source: argv[0] === "--dir-restore" ? token(join(f.from, argv[4])) : undefined,
        target: options.replace ? token(f.target) : undefined,
      };
      const respond = options.respond?.(f);
      const result = await run(executable, argv, {
        ...options,
        respond(line, child) {
          if (line === "copied") observed.writer = token(f.part);
          if (line.startsWith("record ")) observed.record = `${token(f.record)} ${readFileSync(f.record).toString("hex")}`;
          return respond ? respond(line, child) : "c";
        },
      });
      checkReceipts(f, argv, options, result.stdout, observed);
      result.stdout = normalize(result.stdout);
      result.effects = { root: tree(f.root), external: options.other ? tree(f.to) : undefined };
      results.push(result);
    } finally {
      if (options.other) rmSync(f.to, { recursive: true, force: true });
      rmSync(f.root, { recursive: true, force: true });
    }
  }
  assert.deepEqual(results[1], results[0]);
  return results[0];
}

export async function runParity(otherVolume, log = () => {}) {
  assert.equal(process.platform, "darwin");
  assert.equal(process.arch, "arm64");
  const scratch = mkdtempSync(join(tmpdir(), "ave-dir-ops-parity-"));
  const exits = {};
  let passed = 0;
  try {
    const oracles = buildOracle(scratch, [null, ...MACOS_DIR_OPS_TEST_BUILDS.map(({ feature }) => feature)]);
    const selected = [...cases];
    if (otherVolume) {
      assert.notEqual(statSync(otherVolume).dev, statSync(scratch).dev);
      selected.push(["cross-volume rename", args.rename, { other: otherVolume }], ["cross-volume copy", args.copy, { other: otherVolume }]);
    }
    for (const [name, prepare, options = {}] of selected) {
      try {
        const result = await compare(scratch, oracles, prepare, options);
        if (name === "cross-volume rename") assert.equal(result.stdout, "ready\ncross-volume\n");
        if (name === "cross-volume copy") assert.match(result.stdout, /\ncommitted\n$/u);
        exits[result.signal ?? result.status] = (exits[result.signal ?? result.status] ?? 0) + 1;
        passed += 1;
        log(`ok ${name}`);
      } catch (error) {
        throw new Error(`Parity case failed: ${name}`, { cause: error });
      }
    }
    return { passed, exits };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const summary = await runParity(process.argv[2] && resolve(process.argv[2]), console.log);
  console.log(summary);
}
