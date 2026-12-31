// An attended grep_files joins the bytes the host read from several files for one search. These tests hand it every name
// in one listing, so that the files share one window, and change the tree around the opens and around that search.
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({
  listed: [] as string[],
  bound: [] as string[][],
  /** Runs as the search of the files' bytes starts, when all of them are open and read. */
  onBound: undefined as (() => void) | undefined,
  /** Runs before any output of that search can be read. */
  onOutput: undefined as (() => void) | undefined,
  /** Runs in the turn that lists the names, before the first window starts. */
  onListed: undefined as (() => void) | undefined,
  beforeOpen: new Map<string, () => void>(),
  afterOpen: new Map<string, () => void>(),
  failBound: false,
  /** Which starts find no descriptor left: of the search that lists, or of the one over the files' bytes. */
  failStart: undefined as "listing" | "bound" | undefined,
  /** Signals sent to a child that never started. */
  signalled: 0,
  open: 0,
  mostOpen: 0,
}));

vi.mock("../../main/managed-child-processes.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../main/managed-child-processes.js")>();
  const spawnManaged = ((...args: Parameters<typeof actual.spawnManaged>) => {
    const scripted = (source: string) => actual.spawnManaged(process.execPath, ["-e", source], {
      ...args[2], stdio: ["pipe", "pipe", "pipe"], env: { ...args[2]?.env, ELECTRON_RUN_AS_NODE: "1" },
    }, args[3]);
    if (hooks.failStart === (args[1]?.at(-1) === "-" ? "bound" : "listing")) {
      // What Node returns then: no streams, and the error and the end a moment later.
      const child = new EventEmitter();
      const kill = () => { hooks.signalled += 1; return false; };
      Object.assign(child, { exitCode: null, signalCode: null, killed: false, kill });
      process.nextTick(() => {
        child.emit("error", Object.assign(new Error("spawn rg EMFILE"), { code: "EMFILE" }));
        child.emit("close", -1, null);
      });
      return child as never;
    }
    if (args[1]?.at(-1) !== "-") {
      const counted = args[1]?.includes("--count") ? "1\n" : "";
      const listing = scripted(`process.stdout.write(${JSON.stringify(hooks.listed.map(path => `${path}\0${counted}`).join(""))})`);
      const listed = hooks.onListed;
      if (listed) listing.stdout?.once("readable", () => setImmediate(listed));
      return listing;
    }
    hooks.bound.push([...args[1]]);
    hooks.onBound?.();
    if (hooks.failBound) return scripted(`process.stdout.write("1:needle\\n"); process.stderr.write("joined search failed\\n"); process.exitCode = 2;`);
    const child = actual.spawnManaged(...args);
    if (hooks.onOutput && child.stdout) {
      const push = child.stdout.push.bind(child.stdout);
      child.stdout.push = (chunk: unknown, encoding?: BufferEncoding) => {
        const before = hooks.onOutput;
        hooks.onOutput = undefined;
        before?.();
        return push(chunk, encoding);
      };
    }
    return child;
  }) as typeof actual.spawnManaged;
  return { ...actual, spawnManaged };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const open = (async (path: string, ...rest: unknown[]) => {
    hooks.beforeOpen.get(path)?.();
    try {
      const handle = await (actual.open as (path: string, ...rest: unknown[]) => ReturnType<typeof actual.open>)(path, ...rest);
      hooks.mostOpen = Math.max(hooks.mostOpen, ++hooks.open);
      const close = handle.close.bind(handle);
      handle.close = () => { hooks.open -= 1; return close(); };
      return handle;
    }
    finally { hooks.afterOpen.get(path)?.(); }
  }) as typeof actual.open;
  return { ...actual, default: { ...actual, open }, open };
});

const { GrepFilesInputSchema, searchWithRipgrep } = await import("../grep-search.js");
const { allowKeyMaterialInspectionUnder } = await import("../../permissions/sensitive-paths.js");

let base: string;
let project: string;
let secret: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "ave-grep-joined-")));
  project = join(base, "project");
  secret = join(base, "elsewhere", ".ssh", "config");
  mkdirSync(project);
  mkdirSync(dirname(secret), { recursive: true });
  writeFileSync(secret, "needle: API_TOKEN=PROTECTED\n");
  hooks.listed = [];
  hooks.bound = [];
  hooks.onBound = undefined;
  hooks.onOutput = undefined;
  hooks.onListed = undefined;
  hooks.beforeOpen.clear();
  hooks.afterOpen.clear();
  hooks.failBound = false;
  hooks.failStart = undefined;
  hooks.signalled = 0;
  hooks.open = 0;
  hooks.mostOpen = 0;
});

afterEach(() => rmSync(base, { recursive: true, force: true }));

function add(name: string, content: string | Buffer): string {
  const path = join(project, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  hooks.listed.push(path);
  return path;
}

async function grep(input: Record<string, unknown> = {}, signal?: AbortSignal) {
  return searchWithRipgrep(project, GrepFilesInputSchema.parse({ pattern: "needle", ...input }), signal);
}

/** A second name for the protected file stands in for a link the open follows. */
const leadElsewhere = (path: string) => {
  renameSync(path, `${path}.orig`);
  linkSync(secret, path);
};
const leadBack = (path: string) => {
  unlinkSync(path);
  renameSync(`${path}.orig`, path);
};

describe("grep_files searching several files at once", () => {
  it.each(["content", "count", "files_with_matches"] as const)("starts one search for many matching files in %s mode, in listed order", async (outputMode) => {
    const files = Array.from({ length: 40 }, (_, index) => add(`d${Math.floor(index / 10)}/f${String(index).padStart(2, "0")}.txt`, `one\nneedle ${index}\n`));
    const result = await grep({ outputMode });
    expect(result.isError, result.output).toBe(false);
    expect(hooks.bound).toHaveLength(1);
    expect(result.metadata).toMatchObject({ matchCount: 40 });
    const shown = result.output.split("\n").filter(line => line.startsWith(project)).map(line => line.replace(/: 1$/u, ""));
    expect(shown).toEqual(files);
  });

  it("keeps lines, context and gaps inside each file", async () => {
    const a = add("a.txt", "needle a1\na2\na3\na4\nneedle a5");
    const b = add("b.txt", "b1\nb2\nneedle b3\r\n");
    const c = add("c.txt", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("needle c1\nc2\nc3\n")]));
    const d = add("d.txt", "d1\n");
    const result = await grep({ context: 1 });
    expect(hooks.bound).toHaveLength(1);
    expect(result.output.split("\n").slice(2).join("\n")).toBe([
      a, "  1: needle a1", "  2- a2", "  --", "  4- a4", "  5: needle a5", "",
      b, "  2- b2", "  3: needle b3", "",
      c, "  1: needle c1", "  2- c2",
    ].join("\n"));
    expect(result.output).not.toContain(d);
  });

  it("searches a file with a NUL or another encoding on its own", async () => {
    add("a.txt", "needle a\n");
    add("b.txt", "needle b\n");
    const wide = add("c.txt", Buffer.from("\ufeffneedle wide\n", "utf16le"));
    const result = await grep();
    expect(hooks.bound).toHaveLength(2);
    expect(result.output).toContain(`${wide}\n  1: needle wide`);
    expect(result.metadata).toMatchObject({ matchCount: 3 });
  });

  it("searches files one by one when a pattern can tell where the text starts or ends", async () => {
    add("a.txt", "needle a\nneedle again\n");
    add("b.txt", "needle b\nneedle again\n");
    const result = await grep({ pattern: "\\Aneedle", outputMode: "count" });
    expect(hooks.bound).toHaveLength(2);
    expect(result.isError, result.output).toBe(false);
  });

  it("pages across files as if they were searched one by one", async () => {
    const [, b, c] = ["a.txt", "b.txt", "c.txt"].map(name => add(name, "needle 1\nneedle 2\nneedle 3\n"));
    const result = await grep({ limit: 3, offset: 4 });
    expect(result.metadata).toMatchObject({ matchCount: 3, truncated: true, nextOffset: 7 });
    expect(result.output).toContain(`${b}\n  2: needle 2\n  3: needle 3\n\n${c}\n  1: needle 1`);
  });

  it("searches no further large file once the first one fills the page", async () => {
    const [first] = ["a.txt", "b.txt", "c.txt"].map(name => add(name, "needle in a long file\n".repeat(30_000)));
    const result = await grep({ limit: 2 });
    expect(hooks.bound).toHaveLength(1);
    expect(result.output).toContain(`${first}\n  1: needle in a long file\n  2: needle in a long file`);
    expect(result.metadata).toMatchObject({ matchCount: 2, truncated: true, nextOffset: 2 });
  });

  it("leaves out a protected file among the matching ones without opening it", async () => {
    add("a.txt", "needle a\n");
    const hidden = add(".ssh/config", "needle PROTECTED\n");
    add("b.txt", "needle b\n");
    let opened = false;
    hooks.beforeOpen.set(hidden, () => { opened = true; });
    const result = await grep();
    expect(opened).toBe(false);
    expect(result.output).not.toContain("PROTECTED");
    expect(result.metadata).toMatchObject({ matchCount: 2 });
  });

  it("leaves out a listed file whose folder leads to a protected one", async () => {
    add("a.txt", "needle a\n");
    symlinkSync(dirname(secret), join(project, "notes"), "junction");
    hooks.listed.push(join(project, "notes", basename(secret)));
    add("b.txt", "needle b\n");
    try {
      const result = await grep();
      expect(result.output).not.toContain("PROTECTED");
      expect(result.metadata).toMatchObject({ matchCount: 2 });
    } finally { unlinkSync(join(project, "notes")); }
  });

  it("drops only the file that led elsewhere while it was opened", async () => {
    add("a.txt", "needle a\n");
    const swapped = add("b.txt", "needle b\n");
    add("c.txt", "needle c\n");
    hooks.beforeOpen.set(swapped, () => leadElsewhere(swapped));
    hooks.afterOpen.set(swapped, () => leadBack(swapped));
    const result = await grep();
    expect(result.isError, result.output).toBe(false);
    expect(result.output).not.toContain("PROTECTED");
    expect(result.output).not.toContain(swapped);
    expect(result.metadata).toMatchObject({ matchCount: 2 });
  });

  it("shows a file's own lines when its name led elsewhere only while the search ran", async () => {
    add("a.txt", "needle a\n");
    const swapped = add("b.txt", "needle b\n");
    hooks.onBound = () => leadElsewhere(swapped);
    hooks.onOutput = () => leadBack(swapped);
    const result = await grep();
    expect(existsSync(`${swapped}.orig`)).toBe(false);
    expect(result.output).not.toContain("PROTECTED");
    expect(result.output).toContain(`${swapped}\n  1: needle b`);
  });

  it("drops only the file whose name leads elsewhere once the search is done", async () => {
    add("a.txt", "needle a\n");
    const swapped = add("b.txt", "needle b\n");
    add("c.txt", "needle c\n");
    hooks.onBound = () => leadElsewhere(swapped);
    const result = await grep();
    expect(result.output).not.toContain("PROTECTED");
    expect(result.output).not.toContain(swapped);
    expect(result.metadata).toMatchObject({ matchCount: 2 });
  });

  it("shows a certificate and leaves out a private key beside it", async () => {
    const certificate = add("a.pem", "needle certificate\n");
    const key = add("b.pem", "needle PRIVATE_KEY_BYTES\n-----BEGIN PRIVATE KEY-----\n");
    add("c.txt", "needle c\n");
    const withdraw = allowKeyMaterialInspectionUnder(() => [project]);
    try {
      const result = await grep();
      expect(result.output).toContain(certificate);
      expect(result.output).not.toContain(key);
      expect(result.output).not.toContain("PRIVATE_KEY_BYTES");
    } finally { withdraw(); }
  });

  it("judges the bytes it read, not the ones the file holds afterwards", async () => {
    const certificate = "needle certificate\n";
    const target = add("a.pem", certificate);
    add("b.txt", "needle b\n");
    hooks.beforeOpen.set(target, () => writeFileSync(target, "needle PRIVATE_KEY_BYTES\n-----BEGIN PRIVATE KEY-----\n"));
    hooks.onOutput = () => writeFileSync(target, certificate);
    const withdraw = allowKeyMaterialInspectionUnder(() => [project]);
    try {
      const result = await grep();
      expect(result.output).not.toContain(target);
      expect(result.output).not.toContain("PRIVATE_KEY_BYTES");
      expect(result.metadata).toMatchObject({ matchCount: 1 });
    } finally { withdraw(); }
  });

  it("reports a joined search that failed and ends one that is stopped", async () => {
    add("a.txt", "needle a\n");
    add("b.txt", "needle b\n");
    hooks.failBound = true;
    const failed = await grep();
    expect(failed.isError).toBe(true);
    expect(failed.output).toContain("joined search failed");
    hooks.failBound = false;
    const controller = new AbortController();
    hooks.onBound = () => controller.abort(new Error("turn aborted"));
    expect(await grep({}, controller.signal)).toMatchObject({ isError: true, output: "turn aborted" });
  });

  it("reports too many open files and leaves out a file that is gone or refused", async () => {
    add("a.txt", "needle a\n");
    const failing = add("b.txt", "needle b\n");
    const failOpen = (code: string) => hooks.beforeOpen.set(failing, () => { throw Object.assign(new Error(`${code}: injected`), { code }); });
    for (const code of ["EMFILE", "ENFILE"]) {
      failOpen(code);
      expect(await grep()).toMatchObject({ isError: true, output: expect.stringContaining(code) });
    }
    for (const code of ["ENOENT", "EACCES"]) {
      failOpen(code);
      const result = await grep();
      expect(result.isError).toBeFalsy();
      expect(result.output).toContain("a.txt");
      expect(result.output).not.toContain("b.txt");
    }
  });

  it("keeps few files open over many searches at once, also after some failed or were stopped", async () => {
    for (let index = 0; index < 40; index += 1) add(`f${index}.txt`, "needle\n");
    const many = (signal?: AbortSignal) => Promise.all(Array.from({ length: 12 }, () => grep({ outputMode: "count" }, signal)));
    hooks.failBound = true;
    for (const result of await many()) expect(result.isError).toBe(true);
    hooks.failBound = false;
    const controller = new AbortController();
    // The first search to read its files stops all of them while most still wait for their turn.
    hooks.onBound = () => controller.abort(new Error("turn aborted"));
    for (const result of await many(controller.signal)) expect(result).toMatchObject({ isError: true, output: "turn aborted" });
    hooks.onBound = undefined;
    for (const result of await many()) expect(result.metadata).toMatchObject({ matchCount: 40 });
    expect(hooks.open).toBe(0);
    expect(hooks.mostOpen).toBeLessThanOrEqual(128);
  });

  it.each(["listing", "bound"] as const)("reports a %s search that could not be started", async (which) => {
    add("a.txt", "needle a\n");
    add("b.txt", "needle b\n");
    hooks.failStart = which;
    expect(await grep()).toMatchObject({ isError: true, output: expect.stringContaining("could not start ripgrep") });
    expect(hooks.signalled).toBe(0);
  });

  it("counts every line of a dense file", async () => {
    add("a.txt", "needle\n".repeat(5_000));
    add("b.txt", "x\nneedle\n");
    expect((await grep({ outputMode: "count" })).output).toMatch(/a\.txt: 5000[\s\S]*b\.txt: 1/u);
  });

  it("ends when it is stopped after the names are listed and before any is searched", async () => {
    add("a.txt", "needle a\n");
    const controller = new AbortController();
    let opened = false;
    hooks.beforeOpen.set(hooks.listed[0] as string, () => { opened = true; });
    hooks.onListed = () => controller.abort(new Error("turn aborted"));
    expect(await grep({}, controller.signal)).toMatchObject({ isError: true, output: "turn aborted" });
    expect(opened).toBe(false);
  });
});
