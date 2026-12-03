import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { registerSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import * as pathKind from "../../main/windows-path-kind-launcher.js";
import { AGENT_PLUGINS_SCHEMA_URL } from "../../plugins/public-contract.js";
import { readLocalAgentPlugin } from "../package.js";

const fixture = fileURLToPath(new URL("./dos-device-fixture.ps1", import.meta.url));

async function withDosDevice(target: string, run: (drive: string) => Promise<void>): Promise<void> {
  const occupied = await Promise.all(["X:", "Y:", "Z:", "W:"].map(async drive => ({ drive, mapping: await pathKind.queryDosDevice(drive) })));
  const free = occupied.find(({ mapping }) => mapping === null)?.drive;
  if (!free) throw new Error("No free drive letter for the folder fixture");
  const define = (operation: string) => execFileSync("powershell.exe",
    ["-NoProfile", "-NonInteractive", "-File", fixture, operation, free, target], { windowsHide: true });
  define("add");
  try {
    await run(free);
  } finally {
    define("remove");
    expect(await pathKind.queryDosDevice(free)).toBeNull();
  }
}

it.runIf(process.platform === "win32")("captures a package through local subst and chained subst", async () => {
  registerSourceHostResources();
  const root = await mkdtemp(join(tmpdir(), "ave-studio-subst-"));
  try {
    const selected = join(root, "selected");
    await mkdir(selected);
    const manifest = JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_URL, name: "subst-fixture", version: "1.0.0", description: "Fixture" });
    await writeFile(join(selected, "plugin.json"), manifest);
    await withDosDevice(root, async drive => {
      const verify = async (path: string) => {
        const captured = await readLocalAgentPlugin(path);
        expect(captured.files.map(file => [file.path, file.data.toString()])).toEqual([["plugin.json", manifest]]);
      };
      const selectedAlias = join(`${drive}\\`, "selected");
      await verify(selectedAlias);
      await withDosDevice(selectedAlias, async chained => verify(`${chained}\\`));
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

it.runIf(process.platform === "win32")("refuses a subst mapping to a remote drive before accessing the folder", async () => {
  const mapping = vi.spyOn(pathKind, "queryDosDevice").mockImplementation(async drive => {
    if (drive === "X:") return "\\??\\Y:\\selected";
    if (drive === "Y:") return "\\Device\\Mup\\example\\share";
    throw new Error("Unexpected fixture drive");
  });
  try {
    await expect(readLocalAgentPlugin("X:\\selected")).rejects.toThrow("needs the network-folder confirmation");
    expect(mapping.mock.calls).toEqual([["X:"], ["Y:"]]);
  } finally {
    mapping.mockRestore();
  }
});

it.runIf(process.platform === "win32")("discards a package when its subst mapping changes after a native read", async () => {
  registerSourceHostResources();
  const root = await mkdtemp(join(tmpdir(), "ave-studio-subst-"));
  try {
    await writeFile(join(root, "plugin.json"), JSON.stringify({
      $schema: AGENT_PLUGINS_SCHEMA_URL, name: "subst-fixture", version: "1.0.0", description: "Fixture",
    }));
    await withDosDevice(root, async drive => {
      const query = pathKind.queryDosDevice;
      const read = pathKind.readWindowsFolderFile;
      let readCompleted = false;
      const mapping = vi.spyOn(pathKind, "queryDosDevice").mockImplementation(letter =>
        readCompleted && drive === letter ? Promise.resolve("\\Device\\Mup\\example\\share") : query(letter));
      const capture = vi.spyOn(pathKind, "readWindowsFolderFile").mockImplementation(async (...args) => {
        const bytes = await read(...args);
        readCompleted = true;
        return bytes;
      });
      try {
        await expect(readLocalAgentPlugin(`${drive}\\`)).rejects.toThrow("Selected package drive mapping changed");
        expect(readCompleted).toBe(true);
      } finally {
        capture.mockRestore();
        mapping.mockRestore();
      }
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
