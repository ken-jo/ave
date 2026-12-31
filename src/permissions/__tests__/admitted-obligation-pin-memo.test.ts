// windows-permission
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it, vi } from "vitest";
import * as pathFacts from "../../shared/windows-boot-path-facts.js";
import * as localFacts from "../../shared/windows-paths/local-facts.js";
import { localDrive } from "../../__tests__/support/windows-drive-locality.js";
import { takeWindowsHelperLaunches } from "../../__tests__/support/windows-helper-spawns.js";
import { configureHostResources } from "../../main/host-resources.js";
import { windowsPathKindHelperUnavailable } from "../../main/windows-paths/path-kind-launcher.js";
import { withLocalityDecision } from "../../shared/local-path-io.js";
import { setWindowsDriveQueryForTest } from "../../shared/windows-drive-locality.js";
import { captureWindowsLaunchBase } from "../windows-launch-identity.js";
import { admitObligations, admitWindowsLookupPaths, prepareSandboxDenies, withWindowsShellDirectory } from "../admitted-obligation.js";

vi.unmock("../../shared/windows-drive-locality.js");

setWindowsDriveQueryForTest(localDrive);

const failNextPin = vi.hoisted(() => ({ armed: false, before: undefined as (() => void) | undefined }));
vi.mock("../../shared/sync-process.js", async () => (await import("../../__tests__/support/node-sync-process.js")).nodeSyncProcess());
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const counted = (await import("../../__tests__/support/windows-helper-spawns.js")).countingChildProcess(actual);
  const execFileSync = ((...args: Parameters<typeof actual.execFileSync>) => {
    const argv = args[1];
    if (Array.isArray(argv) && argv[0] === "--pin") failNextPin.before?.();
    if (failNextPin.armed && Array.isArray(argv) && argv[0] === "--pin") {
      failNextPin.armed = false;
      // The helper exits 4 when it cannot open or read a requested path.
      throw Object.assign(new Error("Command failed"), { status: 4 });
    }
    return counted.execFileSync(...args);
  }) as typeof actual.execFileSync;
  return { ...counted, execFileSync, default: { ...counted, execFileSync } };
});

describe.runIf(process.platform === "win32")("pin facts within one decision", () => {
  let root: string;
  let a: string;
  let b: string;
  beforeAll(() => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    // Other workers create files in the run temp directory. Its change time would invalidate an otherwise stable pin.
    root = realpathSync.native(mkdtempSync(join(dirname(tmpdir()), "pin-memo-")));
    a = join(root, "a.txt");
    b = join(root, "b.txt");
    writeFileSync(a, "");
    writeFileSync(b, "");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  beforeEach(() => { takeWindowsHelperLaunches(); });
  const pins = () => takeWindowsHelperLaunches()["--pin"] ?? 0;
  const lookUp = (path: string) => admitWindowsLookupPaths([path], "preview").get(path);

  it("reopens the shell directory on the permit owner and never accepts a stale asynchronous pin", async () => {
    const cwd = join(root, "shell-identity");
    mkdirSync(cwd);
    const read = () => admitWindowsLookupPaths([cwd], "pm-cwd-identity").get(cwd);
    const before = await withWindowsShellDirectory(cwd, () => {
      pins();
      const result = read();
      expect(pins()).toBe(0);
      return result;
    });
    expect(before?.kind).toBe("dir");
    const changed = await withWindowsShellDirectory(cwd, () => {
      renameSync(cwd, `${cwd}.previous`);
      mkdirSync(cwd);
      return read();
    });
    expect(changed?.identity).not.toEqual(before?.identity);
    expect(changed?.identity).toEqual(read()?.identity);
  });

  it("rewalks stale parent metadata before shell approval without a second process", async () => {
    const cwd = join(root, "parent-change");
    mkdirSync(cwd);
    const entry = inject("windowsPathFactsWorkerEntry");
    expect(entry).toBeDefined();
    const scope = pathFacts.withWindowsRuntimePathFacts;
    const runtime = vi.spyOn(pathFacts, "withWindowsRuntimePathFacts").mockImplementation(check => scope(check, entry));
    const facts = vi.spyOn(localFacts, "readLocalWindowsFacts");
    try {
      const lookup = () => admitWindowsLookupPaths([cwd], "pm-cwd-identity").get(cwd);
      const expected = lookup()?.identity;
      expect(expected).toBeTruthy();
      const current = await withWindowsShellDirectory(cwd, () => {
        writeFileSync(join(root, "new-sibling"), "");
        pins();
        facts.mockClear();
        return lookup();
      });
      expect(current?.identity).toEqual(expected);
      expect(facts.mock.calls.some(([, args]) => args.includes(cwd))).toBe(true);
      expect(pins()).toBe(0);
    } finally {
      facts.mockRestore();
      runtime.mockRestore();
    }
  });

  it("does not bind a shell directory for an aborted request", async () => {
    const commit = vi.fn();
    const controller = new AbortController();
    const reading = withWindowsShellDirectory(root, commit, controller.signal);
    controller.abort(new Error("shell cancelled"));
    await expect(reading).rejects.toThrow("shell cancelled");
    expect(commit).not.toHaveBeenCalled();
  });

  it("shares the read and write inventory walk but opens both routes again at commit", async () => {
    const request = (access: "read" | "write") => ({
      purpose: "sandbox-config", principal: "os-sandbox", rows: [{
        spelling: { path: a, literal: true }, polarity: { effect: "deny", access }, source: "floor",
      }],
    } as const);
    const requests = [request("read"), request("write")];
    const native = vi.spyOn(realpathSync, "native");
    try {
      const reads = () => native.mock.calls.filter(([path]) => path === a).length;
      const apply = await prepareSandboxDenies(requests);
      expect(reads()).toBe(1);
      native.mockClear();
      const rows = apply(() => requests.map(row => admitObligations(row).admitted[0]));
      expect(rows.map(row => row?.polarity.access)).toEqual(["read", "write"]);
      expect(reads()).toBe(2);
    } finally {
      native.mockRestore();
    }
  });

  it("rechecks boot pins and admits a changed identity only through a fresh walk", async () => {
    const target = join(root, "boot-identity.txt");
    writeFileSync(target, "before");
    const request = {
      purpose: "sandbox-config", principal: "os-sandbox", rows: [{
        spelling: { path: target, literal: true }, polarity: { effect: "deny", access: "read" }, source: "floor",
      }],
    } as const;
    const apply = await prepareSandboxDenies([request]);
    pins();
    const first = apply(() => admitObligations(request)).admitted[0];
    expect(first?.kind).toBe("file");
    expect(pins()).toBe(0);
    renameSync(target, `${target}.old`);
    writeFileSync(target, "after");
    const second = apply(() => admitObligations(request)).admitted[0];
    expect(second?.kind).toBe("file");
    expect(second?.identity).not.toEqual(first?.identity);
    expect(pins()).toBe(1);
    admitObligations(request);
    expect(pins()).toBe(1);
  });

  it("never publishes an old missing deny or a cancelled boot inspection", async () => {
    const target = join(root, "boot-absent");
    const request = {
      purpose: "sandbox-config", principal: "os-sandbox", rows: [{
        spelling: { path: target, literal: true }, polarity: { effect: "deny", access: "write" }, source: "settings",
      }],
    } as const;
    const controller = new AbortController();
    const apply = await prepareSandboxDenies([request], controller.signal);
    expect(apply(() => admitObligations(request)).admitted[0]?.kind).toBe("missing");
    mkdirSync(target);
    expect(apply(() => admitObligations(request)).admitted[0]?.kind).toBe("dir");
    controller.abort(new Error("policy cancelled"));
    const publish = vi.fn();
    expect(() => apply(publish)).toThrow("policy cancelled");
    expect(publish).not.toHaveBeenCalled();
  });

  it("pins a spelling once per decision and every other spelling on its own", () => {
    withLocalityDecision(() => {
      expect(lookUp(a)?.kind).toBe("file");
      expect(pins()).toBe(1);
      expect(lookUp(a)?.kind).toBe("file");
      expect(pins()).toBe(0);
      expect(lookUp(b)?.kind).toBe("file");
      expect(pins()).toBe(1);
    });
  });

  it("measures the launch image, cwd and project twice in two fresh batches inside an enclosing decision", () => {
    const project = join(root, "project");
    mkdirSync(project);
    withLocalityDecision(() => {
      expect(lookUp(a)?.kind).toBe("file");
      expect(pins()).toBe(1);
      const captured = captureWindowsLaunchBase(a, root, { id: "project", root: project });
      expect(captured.project).toMatchObject({ kind: "project", id: "project", root: { path: project } });
      expect(captured.cwd.path).toBe(root);
      expect(captured.image.path).toBe(a);
      expect(pins()).toBe(2);
    });
  });

  it("refuses an image swapped between the read and the closing observation, even with earlier pins in scope", () => {
    const image = join(root, "swap.exe");
    writeFileSync(image, "first");
    withLocalityDecision(() => {
      expect(lookUp(image)?.kind).toBe("file");
      let observed = 0;
      failNextPin.before = () => {
        if (++observed !== 2) return;
        renameSync(image, `${image}.original`);
        writeFileSync(image, "second");
      };
      try {
        expect(() => captureWindowsLaunchBase(image, root)).toThrow(/refused/u);
        expect(observed).toBe(2);
      } finally {
        failNextPin.before = undefined;
      }
    });
  });

  it("pins again in the next decision", () => {
    withLocalityDecision(() => lookUp(a));
    withLocalityDecision(() => lookUp(a));
    expect(pins()).toBe(2);
  });

  it("does not keep a failed pin", () => {
    withLocalityDecision(() => {
      failNextPin.armed = true;
      expect(lookUp(a)).toBeUndefined();
      pins();
      expect(lookUp(a)?.kind).toBe("file");
      expect(pins()).toBe(1);
    });
  });

  it("pins grants afresh within a decision", () => {
    const grant = () => admitObligations({ purpose: "worker-grant", principal: "os-sandbox", rows: [{ spelling: a, polarity: { effect: "allow", access: "read" }, source: "worker-request" }] });
    withLocalityDecision(() => { grant(); grant(); });
    expect(pins()).toBe(2);
  });

  it("does not start native obligation pins after a later drive query fails", () => {
    const firstDrive = root.slice(0, 2).toUpperCase();
    const laterDrive = firstDrive === "Q:" ? "R:" : "Q:";
    const failure = windowsPathKindHelperUnavailable("Drive query failed", "ENETWORKSHAREPATH");
    const query = vi.fn((drive: string) => {
      if (drive === laterDrive) throw failure;
      return localDrive();
    });
    setWindowsDriveQueryForTest(query);
    try {
      expect(() => admitObligations({
        purpose: "worker-grant", principal: "os-sandbox",
        rows: [a, `${laterDrive}/later-target`].map(path => ({ spelling: path, polarity: { effect: "allow", access: "read" }, source: "worker-request" })),
      })).toThrow(expect.objectContaining({
        code: "ENETWORKSHAREPATH",
        path: `\\\\?\\GLOBALROOT\\??\\${laterDrive}`,
        cause: expect.toSatisfy((cause: unknown) => cause === failure),
      }));
      expect(query.mock.calls).toEqual([[firstDrive], [laterDrive]]);
      expect(pins()).toBe(0);
    } finally {
      setWindowsDriveQueryForTest(localDrive);
    }
  });
});
