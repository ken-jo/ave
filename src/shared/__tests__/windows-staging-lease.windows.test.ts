// Feasibility of the native staging lease (`ave-path-kind --staging-lease`), which nothing in production starts yet.
// The helper holds an issued chain S\...\terminal. Two arms test it: a host process, and a ProcessContainer holder
// whose request grants S read-write and denies the terminal. The same container script without the lease is the
// discriminating control. Optional: AVE_TEST_STAGING_WORKER_EXE names the Rust test binary, whose mutation worker
// then also runs inside the container.
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireMxcCapability } from "../../__tests__/support/mxc-capability.js";
import { configureHostResources } from "../../main/host-resources.js";
import { resolveWindowsPathKindHelper } from "../../main/windows-path-kind-launcher.js";
import { buildMxcConfinedChildRequest } from "../../permissions/mxc-confined-child-request.js";
import { mxcSupervisorEnvironment } from "../../permissions/mxc-extension-process.js";
import { resolveHostProgram } from "../host-program-path.js";
import { pinWindowsPaths } from "../windows-path-facts.js";
import { windowsSystemRoot } from "../windows-system-path.js";

const WITNESS = ".ave-staging-witness";

interface Lease {
  readonly child: ChildProcessWithoutNullStreams;
  readonly first: string;
  ask(): Promise<string>;
  release(): Promise<void>;
}

/** Lease arguments for `terminal` under `stage`, with the identities pinned now (the issuer's role). */
function leaseArgs(stage: string, terminal: string, absent: readonly string[]): string[] {
  const [pinned, witness] = pinWindowsPaths([terminal, join(terminal, WITNESS)]);
  const route = [...pinned.ancestors, pinned];
  const strip = (value: string | null): string => {
    if (value === null) throw new Error("missing identity");
    return value.replace(/^0x/, "");
  };
  return ["--staging-lease", stage, terminal, absent.length === 0 ? "-" : absent.join("|"), strip(pinned.volumeSerial),
    ...route.map((facts) => strip(facts.fileId)), strip(witness.fileId)];
}

async function startLease(args: readonly string[]): Promise<Lease> {
  const child = spawn(resolveWindowsPathKindHelper(), args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async (): Promise<string> => {
    const line = await lines.next();
    return line.done ? "closed" : line.value.trim();
  };
  const first = await next();
  return {
    child,
    first,
    ask: async () => {
      child.stdin.write("?");
      return next();
    },
    release: async () => {
      if (child.exitCode !== null) return;
      const exited = new Promise((done) => child.once("exit", done));
      child.stdin.end();
      await exited;
    },
  };
}

const RUNNER = `
const chunks = [];
process.stdin.on("data", (chunk) => chunks.push(chunk)).on("end", async () => {
  const out = {};
  try {
    const sdk = await import("@microsoft/mxc-sdk/v1");
    const result = await sdk.run({ ...JSON.parse(Buffer.concat(chunks).toString("utf8")), timeoutMs: 60000 });
    out.exitCode = result.exitCode;
    out.stdout = result.stdout;
    out.stderr = result.stderr;
  } catch (error) {
    out.threw = String(error && error.message).slice(0, 400);
  }
  process.stdout.write(JSON.stringify(out));
});`;

// The holder's attempts, each reported by Node error code. A successful move is put back so later rows stay comparable.
const PROBE = `
const fs = require("node:fs"), p = require("node:path");
const stage = process.argv[2];
const data = p.join(stage, "data"), worker = p.join(data, "worker"), denied = p.join(worker, "protected");
const out = {};
const attempt = (key, action) => { try { const value = action(); out[key] = value === undefined ? "OK" : value; } catch (error) { out[key] = error.code || String(error); } };
attempt("deniedRead", () => fs.readFileSync(p.join(denied, "marker.txt"), "utf8").trim());
for (const [key, from] of [["parentRename", worker], ["ancestorRename", data], ["deniedRename", denied]]) {
  attempt(key, () => fs.renameSync(from, from + "-moved"));
  if (out[key] === "OK") {
    const moved = from + "-moved";
    const marker = p.join(moved === denied + "-moved" ? moved : p.join(moved, p.relative(from, denied)), "marker.txt");
    attempt(key + "ExposedRead", () => fs.readFileSync(marker, "utf8").trim());
    attempt(key + "Restore", () => fs.renameSync(moved, from));
  }
}
attempt("siblingCycle", () => {
  const sibling = p.join(data, "sibling");
  fs.mkdirSync(sibling); fs.writeFileSync(p.join(sibling, "f"), "1"); fs.writeFileSync(p.join(sibling, "f"), "2");
  fs.renameSync(p.join(sibling, "f"), p.join(sibling, "g")); fs.renameSync(sibling, sibling + "-m"); fs.rmSync(sibling + "-m", { recursive: true });
});
attempt("stageWrite", () => fs.writeFileSync(p.join(stage, "ordinary.txt"), "x"));
process.stdout.write(JSON.stringify(out));
`;

// The carrier escape: move .ave away, create a denied name inside it, move it back.
const CARRIER_PROBE = `
const fs = require("node:fs"), p = require("node:path");
const carrier = p.join(process.argv[2], ".ave");
const out = {};
const attempt = (key, action) => { try { action(); out[key] = "OK"; } catch (error) { out[key] = error.code || String(error); } };
attempt("createCommandsDirect", () => fs.mkdirSync(p.join(carrier, "commands")));
attempt("carrierRename", () => fs.renameSync(carrier, carrier + "-moved"));
if (out.carrierRename === "OK") {
  attempt("createCommandsMoved", () => fs.mkdirSync(p.join(carrier + "-moved", "commands")));
  attempt("carrierRestore", () => fs.renameSync(carrier + "-moved", carrier));
}
out.commandsUnderCarrier = fs.existsSync(p.join(carrier, "commands")) ? "PRESENT" : "absent";
attempt("siblingInCarrier", () => { fs.writeFileSync(p.join(carrier, "note.txt"), "x"); fs.rmSync(p.join(carrier, "note.txt")); });
process.stdout.write(JSON.stringify(out));
`;

describe.runIf(process.platform === "win32")("Windows staging lease feasibility", () => {
  let root: string;
  let stage: string;
  let leases: Lease[];

  beforeEach(() => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    root = realpathSync.native(mkdtempSync(join(process.env.AVE_TEST_TMP_ROOT ?? tmpdir(), "ave-staging-lease-")));
    stage = join(root, "stage");
    leases = [];
  });

  afterEach(async () => {
    for (const lease of leases) await lease.release();
    rmSync(root, { recursive: true, force: true });
  });

  const lease = async (terminal: string, absent: readonly string[] = []): Promise<Lease> => {
    const started = await startLease(leaseArgs(stage, terminal, absent));
    leases.push(started);
    return started;
  };

  it("holds the carrier and every edge from S against host renames, and reports an absent name appearing", async () => {
    const carrier = join(stage, ".ave");
    mkdirSync(carrier, { recursive: true });
    writeFileSync(join(carrier, WITNESS), "");
    const held = await lease(carrier, ["commands", "hooks"]);
    expect(held.first).toBe("ready");
    expect(await held.ask()).toBe("ready");

    const code = (action: () => void): string => {
      try { action(); return "OK"; } catch (error) { return (error as NodeJS.ErrnoException).code ?? "unknown"; }
    };
    // Node maps ERROR_SHARING_VIOLATION to EBUSY.
    expect(code(() => renameSync(stage, `${stage}-moved`))).toBe("EBUSY");
    expect(code(() => renameSync(carrier, join(stage, "moved")))).toBe("EBUSY");
    expect(code(() => rmSync(join(carrier, WITNESS)))).toMatch(/^(EBUSY|EPERM)$/);
    expect(existsSync(join(carrier, WITNESS))).toBe(true);
    expect(code(() => { mkdirSync(join(stage, "sibling")); renameSync(join(stage, "sibling"), join(stage, "sibling-moved")); rmSync(join(stage, "sibling-moved"), { recursive: true }); })).toBe("OK");

    mkdirSync(join(carrier, "hooks"));
    expect(await held.ask()).toBe("lost leaf-present");
    rmSync(join(carrier, "hooks"), { recursive: true });
    // Loss is final for the incarnation.
    expect(await held.ask()).toBe("lost leaf-present");
    await held.release();
    expect(code(() => renameSync(stage, `${stage}-moved`))).toBe("OK");
    renameSync(`${stage}-moved`, stage);
  });

  it("refuses a chain whose witness is missing or whose identity changed", async () => {
    const terminal = join(stage, "data", "protected");
    mkdirSync(terminal, { recursive: true });
    writeFileSync(join(terminal, WITNESS), "");
    const issued = leaseArgs(stage, terminal, []);
    // Same names, new objects: the issued identities no longer match.
    renameSync(join(stage, "data"), join(root, "data-original"));
    mkdirSync(terminal, { recursive: true });
    writeFileSync(join(terminal, WITNESS), "");
    const swapped = await startLease(issued);
    leases.push(swapped);
    expect(swapped.first).toBe("refused identity");
    rmSync(join(stage, "data"), { recursive: true });
    renameSync(join(root, "data-original"), join(stage, "data"));
    const withWitness = leaseArgs(stage, terminal, []);
    rmSync(join(terminal, WITNESS));
    const missing = await startLease(withWitness);
    leases.push(missing);
    expect(missing.first).toBe("refused witness ntstatus:0xc0000034");
  });

  it("keeps the container holder from moving the denied directory's ancestors only while the lease is held", { timeout: 300_000 }, async (context) => {
    await requireMxcCapability(context.skip);
    const systemRoot = windowsSystemRoot();
    const command = realpathSync.native(process.env.AVE_TEST_NODE_EXEC_PATH ?? resolveHostProgram("node"));
    const denied = join(stage, "data", "worker", "protected");
    const probeDirectory = join(root, "probe");
    // `redirect` is the worker's junction target, inside S so the holder may write it.
    const redirect = join(stage, "redirect");
    for (const directory of [denied, join(stage, "home"), join(stage, "temp"), probeDirectory, redirect]) mkdirSync(directory, { recursive: true });
    writeFileSync(join(denied, "marker.txt"), "PROTECTED\n");
    writeFileSync(join(denied, WITNESS), "");
    writeFileSync(join(probeDirectory, "probe.cjs"), PROBE);
    const workerExe = process.env.AVE_TEST_STAGING_WORKER_EXE;
    const request = (exe: string, args: string[], extraRead: string[] = [], env: Record<string, string> = {}, deniedPaths = [denied]) => buildMxcConfinedChildRequest({
      command: exe,
      args,
      cwd: probeDirectory,
      home: join(stage, "home"),
      temp: join(stage, "temp"),
      grants: { readwrite: [stage], readonly: [dirname(command), probeDirectory, ...extraRead], denied: deniedPaths },
      baseEnv: { SystemRoot: systemRoot, PATH: join(systemRoot, "System32") },
      holderEnv: env,
      proxyUrl: "http://127.0.0.1:9",
    });
    const base = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const environment = mxcSupervisorEnvironment(base, join(root, "supervisor-state"));
    const run = (body: unknown): { exitCode?: number; stdout?: string; stderr?: string; threw?: string } => {
      const child = spawnSync(process.execPath, ["-e", RUNNER], { input: JSON.stringify(body), env: environment, encoding: "utf8", windowsHide: true, timeout: 180_000 });
      return JSON.parse(child.stdout) as ReturnType<typeof run>;
    };
    const probe = (): Record<string, string> => {
      const result = run(request(command, [join(probeDirectory, "probe.cjs"), stage]));
      expect(result.threw).toBeUndefined();
      return JSON.parse(result.stdout ?? "{}") as Record<string, string>;
    };
    const acl = (): string => [root, stage, join(stage, "data"), join(stage, "data", "worker"), denied]
      .map((directory) => spawnSync(join(systemRoot, "System32", "icacls.exe"), [directory], { encoding: "utf8", windowsHide: true }).stdout).join("\n");
    const evidence: Record<string, unknown> = { root };

    // Unconfined control: every move works.
    const control = spawnSync(command, [join(probeDirectory, "probe.cjs"), stage], { encoding: "utf8", windowsHide: true });
    evidence.unconfined = JSON.parse(control.stdout) as Record<string, string>;
    expect(evidence.unconfined).toMatchObject({ parentRename: "OK", ancestorRename: "OK", deniedRename: "OK" });

    // Confined, no lease: the discriminator. The SDK denies by name, so a moved ancestor exposes the marker.
    evidence.confinedWithoutLease = probe();

    // Confined, lease held from before the SDK starts until after it ends.
    const before = acl();
    const held = await lease(denied);
    expect(held.first).toBe("ready");
    evidence.confinedWithLease = probe();
    evidence.leaseAfterRun = await held.ask();
    evidence.aclUnchanged = acl() === before;
    // A DACL write on held objects while the lease is live: add an explicit ACE, then remove it.
    evidence.daclWriteWhileHeld = [stage, join(stage, "data"), join(stage, "data", "worker"), denied, join(denied, WITNESS)].map((path) => {
      const icacls = join(systemRoot, "System32", "icacls.exe");
      const grant = spawnSync(icacls, [path, "/grant", "*S-1-5-32-545:(R)"], { encoding: "utf8", windowsHide: true }).status;
      const remove = spawnSync(icacls, [path, "/remove:g", "*S-1-5-32-545"], { encoding: "utf8", windowsHide: true }).status;
      return `${grant}/${remove}`;
    });
    evidence.leaseAfterDaclWrite = await held.ask();
    evidence.aclRestored = acl() === before;
    if (workerExe !== undefined) {
      const chain = [stage, join(stage, "data"), join(stage, "data", "worker"), denied].join("|");
      const result = run(request(realpathSync.native(workerExe), ["--exact", "staging::tests::mutation_worker", "--nocapture", "--test-threads=1"],
        [dirname(realpathSync.native(workerExe))], { AVE_TEST_STAGING_CHAIN: chain, AVE_TEST_STAGING_REDIRECT: redirect }));
      evidence.containerWorker = result.threw ?? result.stdout;
      evidence.leaseAfterWorker = await held.ask();
    }
    await held.release();

    // Carrier shape: an existing .ave the holder can write, with commands and hooks absent and denied by name.
    const carrier = join(stage, ".ave");
    mkdirSync(carrier);
    writeFileSync(join(carrier, WITNESS), "");
    const carrierDenies = [join(carrier, "commands"), join(carrier, "hooks")];
    writeFileSync(join(probeDirectory, "carrier.cjs"), CARRIER_PROBE);
    const carrierProbe = (): Record<string, string> => {
      const result = run(request(command, [join(probeDirectory, "carrier.cjs"), stage], [], {}, carrierDenies));
      expect(result.threw).toBeUndefined();
      return JSON.parse(result.stdout ?? "{}") as Record<string, string>;
    };
    evidence.carrierWithoutLease = carrierProbe();
    evidence.carrierCommandsOnHostAfterNoLease = existsSync(join(carrier, "commands"));
    rmSync(join(carrier, "commands"), { recursive: true, force: true });
    const carrierLease = await lease(carrier, ["commands", "hooks"]);
    expect(carrierLease.first).toBe("ready");
    evidence.carrierWithLease = carrierProbe();
    evidence.carrierLeaseAfterProbe = await carrierLease.ask();
    if (workerExe !== undefined) {
      const result = run(request(realpathSync.native(workerExe), ["--exact", "staging::tests::mutation_worker", "--nocapture", "--test-threads=1"],
        [dirname(realpathSync.native(workerExe))], { AVE_TEST_STAGING_CHAIN: [stage, carrier].join("|"), AVE_TEST_STAGING_REDIRECT: redirect }, carrierDenies));
      evidence.carrierContainerWorker = result.threw ?? result.stdout;
      evidence.carrierLeaseAfterWorker = await carrierLease.ask();
    }
    await carrierLease.release();
    rmSync(join(stage, "witness-link"), { force: true });
    const evidenceFile = process.env.AVE_TEST_STAGING_EVIDENCE;
    if (evidenceFile !== undefined) writeFileSync(evidenceFile, JSON.stringify(evidence, null, 2));

    const withLease = evidence.confinedWithLease as Record<string, string>;
    expect(withLease).toMatchObject({ deniedRead: expect.not.stringMatching(/^PROTECTED$/), siblingCycle: "OK", stageWrite: "OK" });
    for (const key of ["parentRename", "ancestorRename", "deniedRename"]) expect(withLease[key]).not.toBe("OK");
    expect(evidence.leaseAfterRun).toBe("ready");
    expect(evidence.aclUnchanged).toBe(true);
    expect(evidence.daclWriteWhileHeld).toEqual(["0/0", "0/0", "0/0", "0/0", "0/0"]);
    expect(evidence.leaseAfterDaclWrite).toBe("ready");
    expect(evidence.carrierWithLease).toMatchObject({ carrierRename: "EBUSY", commandsUnderCarrier: "absent" });
    expect(readFileSync(join(denied, "marker.txt"), "utf8")).toBe("PROTECTED\n");
    expect(readdirSync(join(stage, "data")).sort()).toEqual(["worker"]);
    if (workerExe !== undefined) {
      const rows = String(evidence.containerWorker);
      expect(rows).not.toContain("-restored");
      for (const edge of ["edge0", "edge1", "edge2"]) {
        for (const operation of ["rename", "posix-rename", "delete", "posix-delete", "delete-on-close"]) expect(rows).toContain(`${edge}-${operation}:32:`);
        // Refused either by the nonempty rule (145) or, in the container, by the sandboxed mount-point rule (5).
        expect(rows).not.toContain(`${edge}-junction:0`);
      }
      expect(evidence.leaseAfterWorker).toBe("ready");
    }
  });
});
