import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVerifiedAveHomePrivacy as installVerifiedAveHomePrivacy } from "../../__tests__/support/ave-home-privacy.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { registerSavedWriteFolderSource } from "../../permissions/saved-write-folders.js";
import * as hostProgramPath from "../../shared/host-program-path.js";
import { resolveShellPathRuntimes } from "../contained-path-runtime.js";

installVerifiedAveHomePrivacy();
withSourceHostResources();

describe.runIf(process.platform === "win32")("the kept search for installed runtimes", () => {
  let root: string;
  let search: ReturnType<typeof vi.spyOn>;
  const at = (...names: string[]) => join(root, ...names);
  const install = (folder: string) => {
    mkdirSync(join(folder, "node_modules", "npm"), { recursive: true });
    writeFileSync(join(folder, "node.exe"), "");
  };
  const node = async (roots: readonly string[] = []) => {
    search.mockClear();
    const { installed, folders } = await resolveShellPathRuntimes(roots);
    return { image: installed.find(({ name }) => name === "node")?.image, open: folders.map(({ folder }) => folder), searched: search.mock.calls.length > 0 };
  };

  beforeEach(async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-runtime-search-")));
    for (const folder of [at("early"), at("user", "temp")]) mkdirSync(folder, { recursive: true });
    install(at("nodejs"));
    for (const name of ["USERPROFILE", "HOME", "LOCALAPPDATA"]) vi.stubEnv(name, at("user"));
    for (const name of ["TEMP", "TMP"]) vi.stubEnv(name, at("user", "temp"));
    vi.stubEnv("PATH", [at("early"), at("absent"), at("nodejs")].join(";"));
    registerSavedWriteFolderSource(async () => []);
    search = vi.spyOn(hostProgramPath, "findHostProgram");
    expect(await node()).toEqual({ image: at("nodejs", "node.exe"), open: [at("nodejs")], searched: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    registerSavedWriteFolderSource(async () => { throw new Error("No source"); });
    rmSync(root, { recursive: true, force: true });
  });

  it("serves the next command, whose own folders are judged anew", async () => {
    expect(await node()).toEqual({ image: at("nodejs", "node.exe"), open: [at("nodejs")], searched: false });
    expect(await node([at("nodejs")])).toEqual({ image: at("nodejs", "node.exe"), open: [], searched: false });
    registerSavedWriteFolderSource(async () => [at("nodejs")]);
    expect(await node()).toEqual({ image: at("nodejs", "node.exe"), open: [], searched: false });
  });

  it.each<[string, () => void, () => string | undefined]>([
    ["PATH", () => { install(at("other")); vi.stubEnv("PATH", at("other")); }, () => at("other", "node.exe")],
    ["an earlier folder, which got the program", () => writeFileSync(at("early", "node.exe"), ""), () => at("early", "node.exe")],
    ["a missing folder, which now exists", () => install(at("absent")), () => at("absent", "node.exe")],
    ["the folder, replaced by another", () => { renameSync(at("nodejs"), at("moved")); mkdirSync(at("nodejs")); }, () => undefined],
    ["the program, removed", () => unlinkSync(at("nodejs", "node.exe")), () => undefined],
    ["the program, replaced", () => { unlinkSync(at("nodejs", "node.exe")); writeFileSync(at("nodejs", "node.exe"), "new"); }, () => at("nodejs", "node.exe")],
  ])("is made again after a change of %s", async (_name, change, image) => {
    change();
    expect(await node()).toMatchObject({ image: image(), searched: true });
    expect(await node()).toMatchObject({ image: image(), searched: false });
  });

  it("is made again after a link on PATH leads elsewhere", async () => {
    install(at("v2"));
    symlinkSync(at("nodejs"), at("current"), "junction");
    vi.stubEnv("PATH", at("current"));
    expect((await node()).open).toEqual([at("nodejs")]);
    unlinkSync(at("current"));
    symlinkSync(at("v2"), at("current"), "junction");
    expect(await node()).toMatchObject({ open: [at("v2")], searched: true });
  });
});
