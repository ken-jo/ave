import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, win32 as winPath } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { contentHash } from "../../__tests__/support/content-hash.js";
import type { WindowsDaclFacts } from "../../shared/windows-path-facts.js";
import {
  _resetMxcDevHolderForTest, assertMxcDevCheckoutAcl, assertMxcDevPackageAcl, parseMxcDevHolderPins,
  prepareMxcDevHolder, stageMxcDevHolder, type MxcDevHolderDependencies, type MxcDevHolderPins, type MxcDevHolderWrites,
} from "../mxc-dev-holder.js";
import { createMxcDevHolderFiles, MxcDevHolderRefusedError, type MxcDevHolderFiles } from "../mxc-dev-holder-files.js";
import { mxcSupervisorEnvironment } from "../mxc-extension-process.js";
import { _resetMxcDevHolderHostForTest, getMxcDevHolderHost, MXC_DEV_HOLDER_HOME_ENV, mxcHolderAppEntry, mxcHolderWorkloadCommand,
  setMxcDevHolderHost } from "../mxc-holder-host.js";

const USER = "S-1-5-21-1-2-3-1001";
const AUTHENTICATED_USERS = "S-1-5-11";
const sha = contentHash;
const allow = (sid: string, mask: number, flags = 0) => ({ type: 0, flags, mask, sid });
const TRUSTED_ACES = [allow(USER, 0x1f01ff), allow("S-1-5-18", 0x1f01ff), allow("S-1-5-32-544", 0x1f01ff)];

function facts(dacl: Partial<NonNullable<WindowsDaclFacts["dacl"]>> = {}): WindowsDaclFacts {
  return {
    exists: true, canonical: null, volumeSerial: null, fileId: null, volumeSerialNumber: null, fileIndex: null, changeTime: null,
    attributes: 0x10, reparseTag: 0, directory: true, reparseTarget: null, ancestors: [], currentUserSid: USER, elevated: false,
    dacl: { identity: { volumeSerial: "1", fileId: "1" }, owner: USER, protected: false, nullDacl: false,
      aces: TRUSTED_ACES, ...dacl },
  };
}

const CHECKOUT = "C:\\Users\\alice\\src\\ave";
// Ave's own container children, each run from the staged copy in a development build.
const CHILDREN = ["plugin-child-main.js", "memory-map-child.js", "browser-code-sandbox-child.js"];
const ownerOnly = (paths: readonly string[]) => paths.map(() => facts());

describe("checkout permission gate", () => {
  it("accepts a checkout only the user, SYSTEM and Administrators can write", async () => {
    await expect(assertMxcDevCheckoutAcl(CHECKOUT, "x64", ownerOnly)).resolves.toBeUndefined();
  });

  it("refuses a checkout another principal can write", async () => {
    const readDacls = (paths: readonly string[]) => paths.map(path => path === CHECKOUT
      ? facts({ aces: [allow(USER, 0x1f01ff), allow(AUTHENTICATED_USERS, 0x1301bf)] }) : facts());
    await expect(assertMxcDevCheckoutAcl(CHECKOUT, "x64", readDacls)).rejects.toThrow(`${CHECKOUT} is writable by ${AUTHENTICATED_USERS}`);
  });

  it("refuses a pins file another principal can write and a folder owned by another principal", async () => {
    const pins = winPath.join(CHECKOUT, "dist", "src", "main", "mxc-dev-holder-pins.json");
    await expect(assertMxcDevCheckoutAcl(CHECKOUT, "x64", paths => paths.map(path => path === pins
      ? facts({ aces: [allow("S-1-15-3-1024-1", 0x2)] }) : facts()))).rejects.toThrow(/writable by S-1-15-3-1024-1/u);
    await expect(assertMxcDevCheckoutAcl(CHECKOUT, "x64", paths => paths.map(path => path.endsWith("node_modules")
      ? facts({ owner: AUTHENTICATED_USERS }) : facts()))).rejects.toThrow(/owned by S-1-5-11/u);
  });

  it("lets others create beside an ancestor but not move or relabel it", async () => {
    const ancestor = "C:\\Users\\alice";
    const withAncestor = (mask: number) => (paths: readonly string[]) => paths.map(path => path === ancestor
      ? facts({ aces: [allow(USER, 0x1f01ff), allow(AUTHENTICATED_USERS, mask)] }) : facts());
    await expect(assertMxcDevCheckoutAcl(CHECKOUT, "x64", withAncestor(0x4))).resolves.toBeUndefined();
    await expect(assertMxcDevCheckoutAcl(CHECKOUT, "x64", withAncestor(0x10000))).rejects.toThrow(/C:\\Users\\alice is writable/u);
    await expect(assertMxcDevCheckoutAcl(CHECKOUT, "x64", withAncestor(0x40000))).rejects.toThrow(MxcDevHolderRefusedError);
  });

  it("checks the sources the development watcher rebuilds from", async () => {
    const checked: string[] = [];
    await assertMxcDevCheckoutAcl(CHECKOUT, "x64", paths => { checked.push(...paths); return ownerOnly(paths); });
    for (const relative of [["src"], ["scripts"], ["package.json"], ["dist", "src", "main"], ["dist", "src", "main", "chunks"]]) {
      expect(checked).toContain(winPath.join(CHECKOUT, ...relative));
    }
    const source = winPath.join(CHECKOUT, "src");
    await expect(assertMxcDevCheckoutAcl(CHECKOUT, "x64", paths => paths.map(path => path === source
      ? facts({ aces: [...TRUSTED_ACES, allow(AUTHENTICATED_USERS, 0x2)] }) : facts()))).rejects.toThrow(`${source} is writable by S-1-5-11`);
  });

  it("checks the checkout folders of the staged packages", async () => {
    const checked: string[] = [];
    const modules = { "pino/index.js": "a".repeat(64), "pino/node_modules/sonic-boom/index.js": "a".repeat(64), "@pinojs/redact/index.js": "a".repeat(64) };
    await assertMxcDevPackageAcl(CHECKOUT, modules, paths => { checked.push(...paths); return ownerOnly(paths); });
    expect(checked).toEqual(["@pinojs", "@pinojs/redact", "pino"].map(name => winPath.join(CHECKOUT, "node_modules", ...name.split("/"))));
    const pino = winPath.join(CHECKOUT, "node_modules", "pino");
    await expect(assertMxcDevPackageAcl(CHECKOUT, modules, paths => paths.map(path => path === pino
      ? facts({ aces: [...TRUSTED_ACES, allow(AUTHENTICATED_USERS, 0x2, 0x01)] }) : facts()))).rejects.toThrow(`${pino} is writable by S-1-5-11`);
  });

  it("counts an inheritable entry on a checked folder as a writer of what is inside it", async () => {
    const main = winPath.join(CHECKOUT, "dist", "src", "main");
    await expect(assertMxcDevCheckoutAcl(CHECKOUT, "x64", paths => paths.map(path => path === main
      ? facts({ aces: [...TRUSTED_ACES, allow(AUTHENTICATED_USERS, 0x2, 0x01 | 0x08)] }) : facts()))).rejects.toThrow(`${main} is writable by S-1-5-11`);
  });

  it("ignores non-inheriting inherit-only and deny entries and refuses a link or unreadable permissions", async () => {
    await expect(assertMxcDevCheckoutAcl(CHECKOUT, "x64", paths => paths.map(() => facts({
      aces: [allow(USER, 0x1f01ff), allow(AUTHENTICATED_USERS, 0x1301bf, 0x08), { type: 1, flags: 0, mask: 0x1301bf, sid: AUTHENTICATED_USERS }],
    })))).resolves.toBeUndefined();
    await expect(assertMxcDevCheckoutAcl(CHECKOUT, "x64", paths => paths.map(path => path === CHECKOUT
      ? { ...facts(), reparseTag: 0xa000000c, attributes: 0x410 } : facts()))).rejects.toThrow(/a link/u);
    await expect(assertMxcDevCheckoutAcl(CHECKOUT, "x64", paths => paths.map(path => path === CHECKOUT
      ? { ...facts(), dacl: null } : facts()))).rejects.toThrow(/unreadable/u);
  });
});

describe("development holder pins", () => {
  const job = "a".repeat(64);
  const app = Object.fromEntries(["mxc-extension-supervisor.js", ...CHILDREN].map(entry => [entry, "c".repeat(64)]));
  const text = (extra: Record<string, unknown> = {}) => JSON.stringify({ version: 2, arch: "x64", job,
    electron: { "electron.exe": "b".repeat(64) }, sdk: {}, modules: {}, app, ...extra });

  it("accepts pins for this architecture and job helper", () => {
    expect(parseMxcDevHolderPins(text(), "x64", job).electron["electron.exe"]).toBe("b".repeat(64));
  });

  it("refuses another architecture, another job helper, a path escape or a bad digest", () => {
    expect(() => parseMxcDevHolderPins(text(), "arm64", job)).toThrow(/do not match this build/u);
    expect(() => parseMxcDevHolderPins(text(), "x64", "d".repeat(64))).toThrow(/do not match this build/u);
    expect(() => parseMxcDevHolderPins(text({ app: { ...app, "../x.js": "c".repeat(64) } }), "x64", job)).toThrow(/invalid path/u);
    expect(() => parseMxcDevHolderPins(text({ modules: { "pino/../../x.js": "c".repeat(64) } }), "x64", job)).toThrow(/invalid path/u);
    expect(() => parseMxcDevHolderPins(text({ sdk: { "koffi/index.js": "zz" } }), "x64", job)).toThrow(/invalid/u);
  });

  it("refuses earlier pins, pins without the plugin child runtime, and a package file pinned twice", () => {
    expect(() => parseMxcDevHolderPins(text({ version: 1 }), "x64", job)).toThrow(/do not match this build/u);
    expect(() => parseMxcDevHolderPins(text({ app: { "mxc-extension-supervisor.js": "c".repeat(64) } }), "x64", job)).toThrow(/incomplete/u);
    expect(() => parseMxcDevHolderPins(text({ sdk: { "koffi/index.js": "d".repeat(64) }, modules: { "koffi/index.js": "d".repeat(64) } }),
      "x64", job)).toThrow(/invalid/u);
  });
});

let root: string;
let checkout: string;
let home: string;

/** A staging fixture: checkout files with pins, an Ave home, and plain-fs writes. */
function fixture(): { pins: MxcDevHolderPins; deps: MxcDevHolderDependencies } {
  checkout = join(root, "checkout");
  home = join(root, "home");
  mkdirSync(join(home, "runtime"), { recursive: true });
  const write = (relative: string, content: string) => {
    const file = join(checkout, relative);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
    return sha(content);
  };
  const pins: MxcDevHolderPins = {
    arch: "x64",
    job: write("resources/windows-job/x64/ave-job.exe", "job"),
    electron: { "electron.exe": write("node_modules/electron/dist/electron.exe", "electron"),
      "ffmpeg.dll": write("node_modules/electron/dist/ffmpeg.dll", "ffmpeg"), "icudtl.dat": write("node_modules/electron/dist/icudtl.dat", "icu") },
    sdk: { "koffi/index.js": write("node_modules/koffi/index.js", "koffi") },
    modules: { "pino/package.json": write("node_modules/pino/package.json", JSON.stringify({ name: "pino", main: "index.js" })),
      "pino/index.js": write("node_modules/pino/index.js", "module.exports = 1;") },
    app: { "mxc-extension-supervisor.js": write("dist/src/main/mxc-extension-supervisor.js", "entry"),
      ...Object.fromEntries(CHILDREN.map(entry => [entry, write(`dist/src/main/${entry}`, "import \"./chunks/a.js\";")])),
      "chunks/a.js": write("dist/src/main/chunks/a.js", "chunk") },
  };
  const writes: MxcDevHolderWrites = {
    mkdir: path => mkdirSync(path),
    copy: (source, target) => copyFileSync(source, target, constants.COPYFILE_EXCL),
    write: (path, content) => writeFileSync(path, content, { flag: "wx" }),
    unlink: path => unlinkSync(path),
    remove: path => rmSync(path, { recursive: true, force: true }),
    rename: (from, to) => renameSync(from, to),
  };
  const files: MxcDevHolderFiles = {
    holdFile: path => existsSync(path) ? { digest: sha(readFileSync(path)), release: () => {} } : undefined,
    holdDirectory: () => ({ release: () => {} }),
  };
  return { pins, deps: { files, writes, readDacls: ownerOnly, checkout, home, arch: "x64", jobSha256: pins.job, assertRuntimeBoundary: () => {} } };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mxc-dev-holder-"));
});
afterEach(() => {
  _resetMxcDevHolderForTest();
  _resetMxcDevHolderHostForTest();
  rmSync(root, { recursive: true, force: true });
});

describe.runIf(process.platform === "win32")("development holder staging", () => {
  it("holds each parent once before copying siblings and keeps it held through the last copy", () => {
    const { pins, deps } = fixture();
    const held = new Set<string>();
    const staged = stageMxcDevHolder(pins, {
      ...deps,
      files: { ...deps.files, holdDirectory: path => {
        expect(held.has(path)).toBe(false);
        held.add(path);
        return { release: () => { held.delete(path); } };
      } },
      writes: { ...deps.writes, copy: (source, target) => {
        expect(held.has(dirname(target))).toBe(true);
        deps.writes.copy(source, target);
      } },
    });
    for (const hold of staged.holds) hold.release();
    expect(held.size).toBe(0);
  });

  it("stages the pinned payload in the installed layout and reuses it only while it verifies", () => {
    const { pins, deps } = fixture();
    const first = stageMxcDevHolder(pins, deps);
    expect(first.copied).toBe(14);
    expect(first.host.executable).toBe(join(first.root, "electron.exe"));
    expect(readFileSync(join(first.host.resources, "windows-job", "x64", "ave-job.exe"), "utf8")).toBe("job");
    expect(readFileSync(join(first.host.resources, "app.asar.unpacked", "node_modules", "koffi", "index.js"), "utf8")).toBe("koffi");
    expect(JSON.parse(readFileSync(join(first.host.resources, "mxc", "x64", "supervisor-runtime-pins.json"), "utf8")))
      .toEqual({ version: 1, arch: "x64", files: { "electron.exe": pins.electron["electron.exe"], "ffmpeg.dll": pins.electron["ffmpeg.dll"] } });
    expect(readFileSync(first.host.supervisorEntry, "utf8")).toBe("entry");
    expect(readFileSync(join(dirname(first.host.supervisorEntry), "chunks", "a.js"), "utf8")).toBe("chunk");
    // The supervisor code has its own module scope beside the staged packages, so a bare name resolves to a staged package.
    const app = dirname(dirname(dirname(dirname(first.host.supervisorEntry))));
    expect(dirname(app)).toBe(join(first.host.resources, "app.asar.unpacked"));
    expect(JSON.parse(readFileSync(join(app, "package.json"), "utf8"))).toEqual({ type: "module", private: true });

    const second = stageMxcDevHolder(pins, deps);
    expect([second.reused, second.copied]).toEqual([14, 0]);

    // A staged file that no longer has its pin is replaced from the checkout, never reused.
    writeFileSync(second.host.executable, "replaced");
    const third = stageMxcDevHolder(pins, deps);
    expect([third.reused, third.copied]).toEqual([13, 1]);
    expect(readFileSync(third.host.executable, "utf8")).toBe("electron");
  });

  it.each(CHILDREN)("runs %s from the staged copy, resolving its package scope and packages inside it", child => {
    const { pins, deps } = fixture();
    const staged = stageMxcDevHolder(pins, deps);
    setMxcDevHolderHost(staged.host);
    const entry = mxcHolderAppEntry(join(checkout, "dist", "src", "main", child));
    const inside = (path: string) => !winPath.relative(staged.root, path).startsWith("..");
    expect(inside(entry)).toBe(true);
    expect(readFileSync(entry, "utf8")).toBe("import \"./chunks/a.js\";");
    // Node reads the nearest package.json above an entry for its module type; it must be the staged app's, never the checkout's.
    let scope: string | undefined;
    for (let directory = dirname(entry); scope === undefined && dirname(directory) !== directory; directory = dirname(directory)) {
      if (existsSync(join(directory, "package.json"))) scope = join(directory, "package.json");
    }
    expect(scope).toBe(join(dirname(dirname(dirname(dirname(entry)))), "package.json"));
    expect(inside(scope ?? "")).toBe(true);
    expect(inside(createRequire(entry).resolve("pino"))).toBe(true);
    // A packaged build's uv folder, which a plugin's runtime read grant names, exists for the container grant.
    expect(existsSync(join(home, "runtime", "uv"))).toBe(true);
  });

  it("refuses to run a child the development copy did not stage", () => {
    const { pins, deps } = fixture();
    setMxcDevHolderHost(stageMxcDevHolder(pins, deps).host);
    expect(() => mxcHolderAppEntry(join(checkout, "dist", "src", "main", "other-child.js"))).toThrow("Development holder has no staged copy of other-child.js");
  });

  it("refuses when the checkout copy does not match its pin", () => {
    const { pins, deps } = fixture();
    writeFileSync(join(checkout, "node_modules", "electron", "dist", "ffmpeg.dll"), "changed after the build");
    expect(() => stageMxcDevHolder(pins, deps)).toThrow(/staged ffmpeg\.dll does not match its pin/u);
  });

  it("removes anything in the staged copy that is not pinned, on a fresh stage and on reuse", () => {
    const { pins, deps } = fixture();
    const first = stageMxcDevHolder(pins, deps);
    const dll = join(first.root, "version.dll");
    const addon = join(first.host.resources, "app.asar.unpacked", "node_modules", "koffi", "extra.node");
    const folder = join(first.host.resources, "mxc", "x64", "planted");
    const shadow = join(first.host.resources, "app.asar.unpacked", "node_modules", "pino", "lib.js");
    const planted = [dll, addon, folder, shadow];
    writeFileSync(dll, "planted");
    writeFileSync(addon, "planted");
    writeFileSync(shadow, "planted");
    mkdirSync(folder);
    const second = stageMxcDevHolder(pins, deps);
    expect([second.reused, second.copied]).toEqual([14, 0]);
    for (const path of planted) expect(existsSync(path), path).toBe(false);
  });

  it("refuses when an unpinned file cannot be removed", () => {
    const { pins, deps } = fixture();
    const first = stageMxcDevHolder(pins, deps);
    writeFileSync(join(first.root, "version.dll"), "planted");
    expect(() => stageMxcDevHolder(pins, { ...deps, writes: { ...deps.writes, remove: () => { throw new Error("in use"); } } }))
      .toThrow(/version\.dll is not part of the staged copy and could not be removed/u);
  });

  it("prunes earlier staged copies only, never the current one or anything else", () => {
    const { pins, deps } = fixture();
    const parent = join(home, "runtime", "mxc-dev-holder");
    const old = join(parent, "f".repeat(32));
    const other = join(parent, "notes");
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, "electron.exe"), "old");
    mkdirSync(other);
    const sibling = join(home, "runtime", "python");
    mkdirSync(sibling);
    const first = stageMxcDevHolder(pins, deps);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(sibling)).toBe(true);
    expect(existsSync(first.host.executable)).toBe(true);
    // A copy another process holds is left.
    mkdirSync(old);
    const held = deps.writes;
    stageMxcDevHolder(pins, { ...deps, writes: { ...held, rename: () => { throw new Error("EBUSY"); } } });
    expect(existsSync(old)).toBe(true);
  });

  it("drops an earlier supervisor copy beside the current one", () => {
    const { pins, deps } = fixture();
    const first = stageMxcDevHolder(pins, deps);
    writeFileSync(join(checkout, "dist", "src", "main", "chunks", "a.js"), "chunk 2");
    const next = stageMxcDevHolder({ ...pins, app: { ...pins.app, "chunks/a.js": sha("chunk 2") } }, deps);
    expect(next.root).toBe(first.root);
    expect(existsSync(first.host.supervisorEntry)).toBe(false);
    expect(readFileSync(join(dirname(next.host.supervisorEntry), "chunks", "a.js"), "utf8")).toBe("chunk 2");
  });
});

describe("the packaged gate", () => {
  it("refuses a packaged run before reading the checkout", async () => {
    const { deps } = fixture();
    let read = false;
    await expect(prepareMxcDevHolder(true, { ...deps, readDacls: (paths) => { read = true; return ownerOnly(paths); } }))
      .rejects.toThrow("Development extension host refused: a packaged build never uses the development holder");
    expect(read).toBe(false);
    expect(getMxcDevHolderHost()).toBeUndefined();
  });

  it.runIf(process.platform === "win32")("runs an unpackaged development build from its staged copy", async () => {
    const { pins, deps } = fixture();
    writeFileSync(join(checkout, "dist", "src", "main", "mxc-dev-holder-pins.json"), JSON.stringify({ version: 2, ...pins }));
    let reads = 0;
    const probe = () => prepareMxcDevHolder(false, {
      ...deps, readDacls: async paths => { reads++; return ownerOnly(paths); },
    });
    const first = probe();
    expect(getMxcDevHolderHost()).toBeUndefined();
    await Promise.all([first, probe()]);
    expect(reads).toBe(2); // One checkout and one package walk shared by both callers.
    const host = getMxcDevHolderHost();
    expect(host?.executable).toMatch(/[\\/]runtime[\\/]mxc-dev-holder[\\/][0-9a-f]{32}[\\/]electron\.exe$/u);
    expect(mxcHolderWorkloadCommand(process.execPath)).toBe(host?.executable);
    expect(mxcHolderWorkloadCommand("C:\\Tools\\other.exe")).toBe("C:\\Tools\\other.exe");
  });

  it.runIf(process.platform === "win32")("refuses an unpackaged run whose staged package folder another principal can write", async () => {
    const { pins, deps } = fixture();
    writeFileSync(join(checkout, "dist", "src", "main", "mxc-dev-holder-pins.json"), JSON.stringify({ version: 2, ...pins }));
    const pino = join(checkout, "node_modules", "pino");
    await expect(prepareMxcDevHolder(false, { ...deps, readDacls: paths => paths.map(path => path === pino
      ? facts({ aces: [allow(AUTHENTICATED_USERS, 0x1301bf)] }) : facts()) })).rejects.toThrow(`${pino} is writable by S-1-5-11`);
    expect(getMxcDevHolderHost()).toBeUndefined();
  });

  it.runIf(process.platform === "win32")("refuses an unpackaged run from a checkout another principal can write", async () => {
    const { deps } = fixture();
    await expect(prepareMxcDevHolder(false, { ...deps, readDacls: paths => paths.map(path => path === checkout
      ? facts({ aces: [allow(AUTHENTICATED_USERS, 0x1301bf)] }) : facts()) })).rejects.toThrow(/is writable by S-1-5-11/u);
    expect(getMxcDevHolderHost()).toBeUndefined();
  });
});

describe.runIf(process.platform === "win32")("held staged files", () => {
  it("rejects a change before the last batch is held and releases earlier batches on failure", () => {
    const { pins, deps } = fixture();
    const modules = { ...pins.modules };
    for (let i = 0; i < 32; i++) {
      const name = `pino/file-${i}.js`;
      writeFileSync(join(checkout, "node_modules", name), name);
      modules[name] = sha(name);
    }
    let executable = "";
    let pending = "";
    const writes: MxcDevHolderWrites = {
      ...deps.writes,
      copy: (source, target) => {
        deps.writes.copy(source, target);
        if (target.endsWith("electron.exe")) executable = target;
        if (target.endsWith("file-31.js")) pending = target;
        if (target.endsWith("ave-job.exe")) {
          expect(() => writeFileSync(executable, "blocked")).toThrow(/EBUSY|EPERM/u);
          writeFileSync(pending, "changed");
        }
      },
    };
    expect(() => stageMxcDevHolder({ ...pins, modules }, { ...deps, writes, files: createMxcDevHolderFiles() }))
      .toThrow(/file-31\.js does not match its pin/u);
    writeFileSync(executable, "released");
    writeFileSync(pending, "released");
  });

  it("hashes exactly the bytes read from each held file across block boundaries, short reads and EOF", () => {
    const files = createMxcDevHolderFiles();
    const holds: { release(): void }[] = [];
    try {
      for (const size of [1024 * 1024 + 17, 7, 0, 1024 * 1024]) {
        const path = join(root, `file-${size}`);
        const bytes = Buffer.alloc(size, size % 251);
        writeFileSync(path, bytes);
        const held = files.holdFile(path);
        if (held) holds.push(held);
        expect(held?.digest).toBe(sha(bytes));
      }
    } finally {
      for (const hold of holds) hold.release();
    }
  });

  it("denies writes, renames and deletes while held and reads the digest through the held handle", () => {
    const file = join(root, "image.exe");
    writeFileSync(file, "pinned bytes");
    const files = createMxcDevHolderFiles();
    const held = files.holdFile(file);
    expect(held?.digest).toBe(sha("pinned bytes"));
    expect(() => writeFileSync(file, "swapped")).toThrow(/EBUSY|EPERM/u);
    expect(() => renameSync(file, `${file}.old`)).toThrow(/EBUSY|EPERM/u);
    expect(() => unlinkSync(file)).toThrow(/EBUSY|EPERM/u);
    held?.release();
    writeFileSync(file, "swapped");
    const again = files.holdFile(file);
    expect(again?.digest).toBe(sha("swapped"));
    again?.release();
    expect(files.holdFile(join(root, "missing.exe"))).toBeUndefined();
  });

  it("denies renaming a held staged folder and refuses a held file that does not match its pin", () => {
    const { pins, deps } = fixture();
    const files = createMxcDevHolderFiles();
    const held: { release(): void }[] = [];
    const tracking: MxcDevHolderFiles = {
      holdFile: path => { const hold = files.holdFile(path); if (hold) held.push(hold); return hold; },
      holdDirectory: (path, shareWrite) => { const hold = files.holdDirectory(path, shareWrite); held.push(hold); return hold; },
    };
    try {
      const staged = stageMxcDevHolder(pins, { ...deps, files: tracking });
      expect(() => renameSync(staged.root, `${staged.root}.old`)).toThrow(/EBUSY|EPERM/u);
      expect(() => writeFileSync(staged.host.executable, "swapped")).toThrow(/EBUSY|EPERM/u);
      for (const hold of staged.holds) hold.release();
      writeFileSync(join(checkout, "node_modules", "electron", "dist", "electron.exe"), "rebuilt");
      writeFileSync(staged.host.executable, "swapped");
      expect(() => stageMxcDevHolder(pins, { ...deps, files: tracking })).toThrow(/staged electron\.exe does not match its pin/u);
    } finally {
      for (const hold of held) hold.release();
    }
  });

  it("lets other runtimes install into the runtime folder while the staged copy is held, and keeps the staged folders fixed", () => {
    const { pins, deps } = fixture();
    const staged = stageMxcDevHolder(pins, { ...deps, files: createMxcDevHolderFiles() });
    const runtime = join(home, "runtime");
    try {
      // The managed Python install moves a fresh tree into place by rename.
      mkdirSync(join(runtime, ".python-stage", "fresh"), { recursive: true });
      renameSync(join(runtime, ".python-stage", "fresh"), join(runtime, "python"));
      writeFileSync(join(runtime, ".python-stage", "file"), "x");
      renameSync(join(runtime, ".python-stage", "file"), join(runtime, "file"));
      expect(existsSync(join(runtime, "python"))).toBe(true);
      expect(() => renameSync(runtime, `${runtime}.old`)).toThrow(/EBUSY|EPERM/u);
      expect(() => renameSync(join(runtime, "mxc-dev-holder"), join(runtime, "moved"))).toThrow(/EBUSY|EPERM/u);
      expect(() => renameSync(staged.root, `${staged.root}.old`)).toThrow(/EBUSY|EPERM/u);
    } finally {
      for (const hold of staged.holds) hold.release();
    }
  });

  it("refuses a staged folder or file that is a link", () => {
    const files = createMxcDevHolderFiles();
    const target = join(root, "target");
    mkdirSync(target);
    writeFileSync(join(target, "image.exe"), "bytes");
    const junction = join(root, "junction");
    execFileSync("cmd.exe", ["/d", "/c", "mklink", "/J", junction, target], { stdio: "ignore" });
    expect(() => files.holdDirectory(junction)).toThrow(/is a link or not the expected kind/u);
    expect(() => files.holdFile(target)).toThrow(MxcDevHolderRefusedError);
    expect(() => files.holdDirectory(join(target, "image.exe"))).toThrow(/is a link or not the expected kind/u);
    files.holdDirectory(target).release();
  });

  it("refuses to stage through a junction in the staged copy", () => {
    const { pins, deps } = fixture();
    const first = stageMxcDevHolder(pins, deps);
    const elsewhere = join(root, "elsewhere");
    renameSync(first.host.resources, elsewhere);
    execFileSync("cmd.exe", ["/d", "/c", "mklink", "/J", first.host.resources, elsewhere], { stdio: "ignore" });
    try {
      expect(() => stageMxcDevHolder(pins, { ...deps, files: createMxcDevHolderFiles() })).toThrow(/resources is a link or not the expected kind/u);
    } finally {
      // Removing the tree with the junction still in it leaves the temp folder behind.
      rmdirSync(first.host.resources);
    }
  });
});

describe.runIf(process.platform === "win32")("the development hold mode", () => {
  it("holds a staged image only with its pinned digest and trusted writers", async () => {
    const { createRequire } = await import("node:module");
    const { holdMxcSupervisorImage } = await import("../mxc-supervisor-image-hold.js");
    const { MxcImagePathUnverifiedError, MxcInstallAclWeakError } = await import("../mxc-extension-errors.js");
    const kernel = (createRequire(import.meta.url)("koffi") as typeof import("koffi")).load("kernel32.dll");
    const staged = join(root, "staged");
    const image = join(staged, "electron.exe");
    mkdirSync(staged);
    writeFileSync(image, "staged image");
    const trustedWriters = new Set([USER, "S-1-5-18", "S-1-5-32-544"]);
    const dacl = (aces = TRUSTED_ACES) => () => ({ owner: USER, nullDacl: false, aces });
    const hold = (digest: string, readDacl = dacl()) => holdMxcSupervisorImage(kernel, `"${image}" --flag`, staged, readDacl,
      staged.slice(0, 3), undefined, undefined, undefined, { imageSha256: digest, trustedWriters });
    const held = hold(sha("staged image"));
    expect(held.command).toMatch(/^"\\\\\.\\GLOBALROOT\\Device\\HarddiskVolume\d+\\.*electron\.exe" --flag$/u);
    held.release();
    expect(() => hold(sha("other bytes"))).toThrow(MxcImagePathUnverifiedError);
    expect(() => hold(sha("staged image"), dacl([allow(USER, 0x1f01ff), allow(AUTHENTICATED_USERS, 0x2)]))).toThrow(MxcInstallAclWeakError);
  });
});

describe("the supervisor's development hold mode", () => {
  it.runIf(process.platform === "win32")("is refused unless the supervisor runs from the copy staged under its Ave home", async () => {
    const { assertMxcDevStagedExecutable } = await import("../mxc-dev-staged-image.js");
    const digest = "0123456789abcdef0123456789abcdef";
    const plant = (base: string, ...segments: string[]): string => {
      const image = join(base, ...segments, "electron.exe");
      mkdirSync(dirname(image), { recursive: true });
      writeFileSync(image, "image");
      return image;
    };
    const home = join(root, "home");
    const staged = plant(home, "runtime", "mxc-dev-holder", digest);
    expect(() => assertMxcDevStagedExecutable(staged, home)).not.toThrow();
    expect(() => assertMxcDevStagedExecutable(staged, home.toUpperCase())).not.toThrow();
    const elsewhere = plant(join(root, "elsewhere"), "runtime", "mxc-dev-holder", digest);
    const linked = join(home, "runtime", "mxc-dev-holder", "fedcba9876543210fedcba9876543210");
    execFileSync("cmd.exe", ["/d", "/c", "mklink", "/J", linked, dirname(elsewhere)], { stdio: "ignore" });
    try {
      for (const [image, from] of [[elsewhere, home], [staged, undefined], [staged, join(root, "elsewhere")],
        [join(linked, "electron.exe"), home], [plant(home, "runtime", "mxc-dev-holder"), home],
        [join(home, "runtime", "mxc-dev-holder", "a".repeat(32), "electron.exe"), home], ["C:\\Program Files\\Ave\\Ave.exe", home]] as const) {
        expect(() => assertMxcDevStagedExecutable(image, from), `${image} under ${from}`).toThrow(/only the development copy staged under the Ave home/u);
      }
    } finally {
      rmdirSync(linked);
    }
  });

  it("names the staged copy's Ave home to the supervisor only when a development copy is staged", () => {
    const base = { SystemRoot: "C:\\Windows", PATH: "C:\\Windows\\System32" };
    const state = join(root, "supervisor-state");
    expect(mxcSupervisorEnvironment(base, state)[MXC_DEV_HOLDER_HOME_ENV]).toBeUndefined();
    setMxcDevHolderHost({ executable: "C:\\h\\electron.exe", resources: "C:\\h\\resources", supervisorEntry: "C:\\h\\s.js",
      entries: {}, home: "C:\\Users\\alice\\.ave" });
    expect(mxcSupervisorEnvironment(base, state)[MXC_DEV_HOLDER_HOME_ENV]).toBe("C:\\Users\\alice\\.ave");
  });

  it("checks the image before anything else when the hold mode is created", async () => {
    const { createMxcDevStagedImageHold } = await import("../mxc-dev-staged-image.js");
    const unused = new Proxy({}, { get: () => { throw new Error("touched"); } });
    expect(() => createMxcDevStagedImageHold(unused as never, unused as never, unused as never, () => undefined, "C:\\x\\resources", "x64"))
      .toThrow(/only the development copy staged under the Ave home/u);
  });
});
