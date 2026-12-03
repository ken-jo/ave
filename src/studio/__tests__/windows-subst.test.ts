import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { registerSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import * as pathKind from "../../main/windows-path-kind-launcher.js";
import * as manifestParser from "../../plugins/agent-plugin-manifest.js";
import { AGENT_PLUGINS_SCHEMA_URL } from "../../plugins/public-contract.js";
import { importStudioArchive } from "../import.js";
import { readLocalAgentPlugin } from "../package.js";

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof fs>();
  return { ...actual, lstat: vi.fn(actual.lstat), readFile: vi.fn(actual.readFile) };
});

const fixture = fileURLToPath(new URL("./dos-device-fixture.ps1", import.meta.url));

function define(operation: string, drive: string, target: string) {
  execFileSync("powershell.exe",
    ["-NoProfile", "-NonInteractive", "-File", fixture, operation, drive, target], { windowsHide: true });
}

async function withDosDevice(target: string, run: (drive: string) => Promise<void>, afterAdd?: (drive: string) => void): Promise<void> {
  const occupied = await Promise.all(["X:", "Y:", "Z:", "W:"].map(async drive => ({ drive, mapping: await pathKind.queryDosDevice(drive) })));
  const free = occupied.find(({ mapping }) => mapping === null)?.drive;
  if (!free) throw new Error("No free drive letter for the folder fixture");
  try {
    define("add", free, target);
    afterAdd?.(free);
    await run(free);
  } finally {
    try {
      define("remove", free, target);
    } finally {
      expect(await pathKind.queryDosDevice(free)).toBeNull();
    }
  }
}

async function withFixturePackage(run: (root: string, manifest: string) => Promise<void>) {
  registerSourceHostResources();
  const root = await fs.mkdtemp(join(tmpdir(), "ave-studio-subst-"));
  try {
    const selected = join(root, "selected");
    await fs.mkdir(selected);
    const manifest = JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_URL, name: "subst-fixture", version: "1.0.0", description: "Fixture" });
    await fs.writeFile(join(selected, "plugin.json"), manifest);
    await run(root, manifest);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

it.runIf(process.platform === "win32").each(["local", "chained"])("captures a package through %s subst", async (kind) => {
  await withFixturePackage(async (root, manifest) => {
    const verify = async (path: string) => {
      const captured = await readLocalAgentPlugin(path);
      expect(captured.files.map(file => [file.path, file.data.toString()])).toEqual([["plugin.json", manifest]]);
    };
    await withDosDevice(root, async drive => {
      const alias = join(`${drive}\\`, "selected");
      if (kind === "chained") await withDosDevice(alias, async chained => verify(`${chained}\\`));
      else await verify(alias);
    });
  });
}, 60_000);

it.runIf(process.platform === "win32")("captures a contained junction using the selected subst spelling", async () => {
  await withFixturePackage(async root => {
    const selected = join(root, "selected");
    const content = join(selected, "server", "content");
    await fs.mkdir(content, { recursive: true });
    await fs.writeFile(join(content, "note.txt"), "captured once");
    await withDosDevice(root, async drive => {
      const alias = join(`${drive}\\`, "selected");
      await fs.symlink(join(alias, "server", "content"), join(selected, "server", "linked"), "junction");
      const symlink = join(selected, "server", "symlink.txt");
      let hasSymlink = true;
      try {
        await fs.symlink(join(content, "note.txt"), symlink, "file");
      } catch (error) {
        if (!["EACCES", "EPERM", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        hasSymlink = false;
      }
      const preview = await readLocalAgentPlugin(alias);
      expect(preview.files.find(({ path }) => path === "server/linked/note.txt")?.data.toString()).toBe("captured once");
      const draft = await importStudioArchive(alias);
      expect(draft.files.find(({ path }) => path === "server/linked/note.txt")?.data.toString()).toBe("captured once");
      if (hasSymlink) {
        for (const capture of [preview, draft]) {
          expect(capture.files.find(({ path }) => path === "server/symlink.txt")?.data.toString()).toBe("captured once");
        }
      }
    });
  });
}, 60_000);

it.runIf(process.platform === "win32").each([
  { operation: "preview", source: "X:\\selected" },
  { operation: "draft", source: "X:\\selected" },
  { operation: "draft", source: "X:\\selected.zip" },
  { operation: "draft", source: "\\\\example\\share\\selected.zip" },
])("$operation refuses $source before source I/O", async ({ operation, source }) => {
  const mapping = vi.spyOn(pathKind, "queryDosDevice").mockImplementation(async drive => {
    if (drive === "X:") return "\\??\\Y:\\selected";
    if (drive === "Y:") return "\\Device\\Mup\\example\\share";
    throw new Error("Unexpected fixture drive");
  });
  const fault = () => { throw new Error("Unexpected source I/O"); };
  vi.mocked(fs.lstat).mockClear();
  vi.mocked(fs.readFile).mockClear();
  const probes: Array<{ mockRestore(): void }> = [
    vi.spyOn(fs, "lstat").mockImplementation(fault),
    vi.spyOn(fs, "readFile").mockImplementation(fault),
    vi.spyOn(pathKind, "listWindowsFolder").mockImplementation(fault),
    vi.spyOn(pathKind, "readWindowsFolderFile").mockImplementation(fault),
  ];
  if ("holdWindowsFolderSelection" in pathKind) probes.push(vi.spyOn(pathKind, "holdWindowsFolderSelection").mockImplementation(fault));
  if ("statWindowsFolderEntry" in pathKind) probes.push(vi.spyOn(pathKind, "statWindowsFolderEntry").mockImplementation(fault));
  try {
    await expect((operation === "preview" ? readLocalAgentPlugin : importStudioArchive)(source)).rejects.toMatchObject({ code: "capture-remote-target" });
    for (const probe of probes) expect(probe).not.toHaveBeenCalled();
    expect(mapping.mock.calls).toEqual(source.startsWith("X:") ? [["X:"], ["Y:"]] : []);
  } finally {
    mapping.mockRestore();
    for (const probe of probes) probe.mockRestore();
  }
});

it.runIf(process.platform === "win32")("refuses install preview through a reparse prefix before raw metadata access", async () => {
  await withFixturePackage(async root => {
    const redirect = join(root, "redirect");
    await fs.symlink(root, redirect, "junction");
    await withDosDevice(redirect, async drive => {
      const stat = vi.mocked(fs.lstat).mockClear();
      try {
        await expect(readLocalAgentPlugin(join(`${drive}\\`, "selected"))).rejects.toMatchObject({ code: "capture-stale-object" });
        expect(stat.mock.calls.some(([path]) => String(path).startsWith(redirect))).toBe(false);
      } finally {
        stat.mockClear();
      }
    });
  });
}, 60_000);

it.runIf(process.platform === "win32")("discards a package at the final boundary and checks every subst binding", async () => {
  await withFixturePackage(async root => {
    await withDosDevice(root, async inner => withDosDevice(join(`${inner}\\`, "selected"), async outer => {
      const query = pathKind.queryDosDevice;
      const parse = manifestParser.parseAgentPluginManifest;
      let ready = false;
      const finalQueries: string[] = [];
      const mapping = vi.spyOn(pathKind, "queryDosDevice").mockImplementation(async letter => {
        if (!ready) return query(letter);
        finalQueries.push(letter);
        return letter === outer ? "\\Device\\Mup\\example\\share" : query(letter);
      });
      const parser = vi.spyOn(manifestParser, "parseAgentPluginManifest").mockImplementation((bytes, options) => {
        const parsed = parse(bytes, options);
        if (options?.onIgnoredField) ready = true;
        return parsed;
      });
      try {
        await expect(readLocalAgentPlugin(`${outer}\\`)).rejects.toMatchObject({ code: "capture-drive-changed" });
        expect(ready).toBe(true);
        expect(finalQueries).toEqual([outer, inner, root.slice(0, 2).toUpperCase()]);
      } finally {
        parser.mockRestore();
        mapping.mockRestore();
      }
    }));
  });
}, 60_000);

it.runIf(process.platform === "win32")("removes the exact fixture mapping when add succeeds but its response is lost", async () => {
  await withFixturePackage(async root => {
    let acquired: string | undefined;
    try {
      await expect(withDosDevice(root, async () => { throw new Error("Unexpected callback"); }, drive => {
        acquired = drive;
        throw new Error("Fixture add response lost");
      })).rejects.toThrow("Fixture add response lost");
      if (!acquired) throw new Error("Fixture add did not complete");
      expect(await pathKind.queryDosDevice(acquired)).toBeNull();
    } finally {
      if (acquired && await pathKind.queryDosDevice(acquired) === `\\??\\${root}`) define("remove", acquired, root);
    }
  });
}, 60_000);
