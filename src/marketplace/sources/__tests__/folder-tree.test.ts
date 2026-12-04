import { describe, expect, it } from "vitest";
import { FakeVolume, marketplaceRefusal as failure, TEST_FOLDER_LIMITS } from "../../__tests__/fixtures/folder-fs.js";
import { resolveFolderRoot } from "../../net/source-input.js";
import { FolderTree } from "../folder-tree.js";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";

withSourceHostResources();

const AT = "2026-10-02T00:00:00.000Z";

async function treeOf(volume: FakeVolume, path: string, networkConsented = false): Promise<FolderTree> {
  const root = await resolveFolderRoot(path, volume.platform, volume, networkConsented);
  return new FolderTree({ fs: volume, platform: volume.platform, root, readAt: AT, limits: TEST_FOLDER_LIMITS, networkConsented });
}

const text = (files: Array<{ path: string; data: Buffer }>) => Object.fromEntries(files.map((file) => [file.path, file.data.toString("utf8")]));

describe("Extension build capture", () => {
  it("skips repository metadata before stat at every depth", async () => {
    const volume = new FakeVolume("linux")
      .file("/build/plugin.json", "{}")
      .file("/build/.git/config", "metadata").fail("/build/.git", "EACCES")
      .file("/build/dist/.GIT", "metadata").fail("/build/dist/.GIT", "EACCES")
      .file("/build/dist/.bin/start", "payload");
    const tree = await treeOf(volume, "/build");
    expect(text(await tree.readExtensionBuildFiles(""))).toEqual({
      "plugin.json": "{}", "dist/.bin/start": "payload",
    });
    expect(volume.paths("lstat")).not.toContain("/build/.git");
    expect(volume.paths("lstat")).not.toContain("/build/dist/.GIT");
  });

  it("follows an ordinary Windows junction into the build and reads the backing files once", async () => {
    const volume = new FakeVolume("win32", { drives: { "C:": "\\Device\\HarddiskVolume3" } })
      .file("C:\\build\\plugin.json", "{}")
      .file("C:\\build\\output\\main.exe", "native output")
      .link("C:\\build\\dist", "C:\\build\\output");
    const tree = await treeOf(volume, "C:\\build");
    expect(await tree.readExtensionBuildManifest("")).toEqual(Buffer.from("{}"));
    expect(text(await tree.readExtensionBuildFiles(""))).toEqual({
      "dist/main.exe": "native output", "output/main.exe": "native output", "plugin.json": "{}",
    });
    expect(volume.paths("open").sort()).toEqual(["C:\\build\\output\\main.exe", "C:\\build\\plugin.json"]);
  });

  it("refuses excluded build content even when the manifest names it through an alias", async () => {
    const volume = new FakeVolume("linux")
      .file("/build/.git/custom", "{}")
      .link("/build/plugin.json", ".git/custom");
    const tree = await treeOf(volume, "/build");
    await expect(tree.readExtensionBuildManifest("")).rejects.toThrow("link-to-skipped");
    expect(volume.paths("open")).toEqual([]);
  });

  it.each(["special", "unreadable", "escaping link"] as const)("refuses a %s input under .bin", async kind => {
    const path = "/build/node_modules/.bin/tool";
    const volume = new FakeVolume("linux").file("/build/plugin.json", "{}");
    if (kind === "special") volume.special(path);
    else if (kind === "unreadable") volume.file(path, "tool").fail(path, "EACCES");
    else volume.file("/outside", "outside").link(path, "/outside");
    const tree = await treeOf(volume, "/build");
    await expect(tree.readExtensionBuildFiles("")).rejects.toThrow();
    expect(volume.paths("open")).not.toContain("/outside");
  });

  it("fails if a file changes after its bytes were read", async () => {
    const volume = new FakeVolume("linux").file("/build/plugin.json", "{}").file("/build/dist/main.js", "first").dir("/build/dist/other");
    const tree = await treeOf(volume, "/build");
    volume.hook = ({ op, path }) => {
      if (op !== "readdir" || path !== "/build/dist/other") return;
      volume.hook = null;
      volume.remove("/build/dist/main.js").file("/build/dist/main.js", "next");
    };
    await expect(tree.readExtensionBuildFiles("")).rejects.toMatchObject({
      code: "SOURCE_LOCAL_UNREADABLE", detail: { reason: "changed-during-read" },
    });
  });
});

describe("links inside a folder (§18.4.5)", () => {
  it("installs an inside link as a regular file holding its target's bytes", async () => {
    const volume = new FakeVolume("linux")
      .file("/m/skills/note/SKILL.md", "real skill\n")
      .file("/m/shared/notes.md", "shared notes\n")
      .link("/m/skills/note/notes.md", "../../shared/notes.md");
    const tree = await treeOf(volume, "/m");
    const pkg = await tree.packageAt("skills/note", "skill");
    expect(text(pkg.files)).toEqual({ "SKILL.md": "real skill\n", "notes.md": "shared notes\n" });
    expect(volume.paths("open")).not.toContain("/m/skills/note/notes.md");
    expect(volume.paths("open")).toContain("/m/shared/notes.md");
  });

  it("refuses a link outside the folder as link-outside-folder using only metadata on its target", async () => {
    const volume = new FakeVolume("linux")
      .file("/m/skills/note/SKILL.md", "skill\n")
      .file("/home/example/.ssh/id_ed25519", "PRIVATE KEY\n")
      .link("/m/skills/note/key.md", "/home/example/.ssh/id_ed25519");
    const tree = await treeOf(volume, "/m");
    const error = await failure(tree.packageAt("skills/note", "skill"));
    expect(error).toMatchObject({ code: "CONTENT_RULE_VIOLATION", detail: { reason: "link-outside-folder", path: "skills/note/key.md", target: "/home/example/.ssh/id_ed25519" } });
    expect(volume.calls.filter(({ op, path }) => path.startsWith("/home/example") && op !== "lstat")).toEqual([]);
  });

  it("stops a chain root/a → root/b → \\\\attacker\\share at b's text, with no call on any \\\\attacker path (Windows)", async () => {
    const volume = new FakeVolume("win32", { drives: { "C:": "\\Device\\HarddiskVolume3" } })
      .file("C:\\m\\skills\\note\\SKILL.md", "skill\n")
      .link("C:\\m\\skills\\note\\a.md", "..\\..\\b")
      .link("C:\\m\\b", "\\\\attacker\\share\\loot");
    const tree = await treeOf(volume, "C:\\m");
    const error = await failure(tree.packageAt("skills/note", "skill"));
    expect(error).toMatchObject({ code: "CONTENT_RULE_VIOLATION", detail: { reason: "link-to-network", path: "b", target: "\\\\attacker\\share\\loot" } });
    expect(volume.calls.some((call) => call.path.toLowerCase().includes("attacker"))).toBe(false);
  });

  it("refuses a junction to a share in an ancestor of a package as link-to-network, with no call on the share", async () => {
    const volume = new FakeVolume("win32", { drives: { "C:": "\\Device\\HarddiskVolume3" } })
      .file("C:\\m\\marketplace.json", "{}")
      .link("C:\\m\\skills", "\\\\attacker\\share\\skills");
    const tree = await treeOf(volume, "C:\\m");
    const error = await failure(tree.packageAt("skills/note", "skill"));
    expect(error).toMatchObject({ code: "CONTENT_RULE_VIOLATION", detail: { reason: "link-to-network", path: "skills" } });
    expect(volume.calls.some((call) => call.path.toLowerCase().includes("attacker"))).toBe(false);
  });

  it("refuses a link to a mapped network drive by the drive's mapping, and a loop", async () => {
    const volume = new FakeVolume("win32", { drives: { "C:": "\\Device\\HarddiskVolume3", "Z:": "\\Device\\Mup\\;LanmanRedirector\\files\\s" } })
      .file("C:\\m\\skills\\note\\SKILL.md", "skill\n")
      .link("C:\\m\\skills\\note\\z.md", "Z:\\loot.md");
    const tree = await treeOf(volume, "C:\\m");
    expect(await failure(tree.packageAt("skills/note", "skill"))).toMatchObject({ detail: { reason: "link-to-network" } });
    expect(volume.calls.filter((call) => call.path.startsWith("Z:")).map((call) => call.op)).toEqual(["queryDosDevice"]);

    const loop = new FakeVolume("linux").file("/m/skills/note/SKILL.md", "s").link("/m/skills/note/x", "y").link("/m/skills/note/y", "x");
    const looped = await treeOf(loop, "/m");
    expect(await failure(looped.packageAt("skills/note", "skill"))).toMatchObject({ code: "CONTENT_RULE_VIOLATION", detail: { reason: "limit" } });
  });
});

describe("swaps during a read (§18.4.5)", () => {
  it("fails an fstat identity mismatch as changed-during-read", async () => {
    const volume = new FakeVolume("linux").file("/m/marketplace.json", "{}");
    const tree = await treeOf(volume, "/m");
    const original = volume.fstat.bind(volume);
    volume.fstat = async (handle) => ({ ...(await original(handle)), ino: 999_999n });
    expect(await failure(tree.readFile("marketplace.json", 1024))).toMatchObject({ code: "SOURCE_LOCAL_UNREADABLE", detail: { reason: "changed-during-read" } });
  });

  it("rechecks the named file after reading the matching handle", async () => {
    const path = "/m/plugin.json";
    const volume = new FakeVolume("linux").file(path, "{}");
    const tree = await treeOf(volume, "/m");
    const read = volume.read.bind(volume);
    volume.read = async (handle, maxBytes) => {
      const bytes = await read(handle, maxBytes);
      volume.remove(path).file(path, "replacement");
      return bytes;
    };
    expect(await failure(tree.readFile("plugin.json", 1024))).toMatchObject({
      detail: { reason: "changed-during-read" },
    });
  });

  it("catches an ancestor swap still in place after the read, and no byte of the outside file reaches the package", async () => {
    const volume = new FakeVolume("linux")
      .file("/m/skills/note/SKILL.md", "inside skill\n")
      .file("/outside/note/SKILL.md", "OUTSIDE SECRET\n");
    const tree = await treeOf(volume, "/m");
    let swapped = false;
    volume.hook = (call) => {
      if (!swapped && call.op === "lstat" && call.path === "/m/skills/note/SKILL.md") {
        swapped = true;
        volume.remove("/m/skills/note").link("/m/skills/note", "/outside/note");
      }
    };
    const error = await failure(tree.packageAt("skills/note", "skill"));
    expect(error).toMatchObject({ code: "SOURCE_LOCAL_UNREADABLE", detail: { reason: "changed-during-read" } });
    expect(swapped).toBe(true);
    // An ancestor swap may expose bytes, but the parent-chain recheck must discard them.
    expect(volume.paths("open")).toContain("/m/skills/note/SKILL.md");
    expect(JSON.stringify(error)).not.toContain("OUTSIDE SECRET");
  });

  it("refuses a distinct file when the original ancestor is restored before the recheck", async () => {
    const volume = new FakeVolume("linux")
      .file("/m/skills/note/SKILL.md", "inside skill\n")
      .file("/outside/note/SKILL.md", "OUTSIDE\n");
    const tree = await treeOf(volume, "/m");
    let phase: "before" | "swapped" | "restored" = "before";
    volume.hook = (call) => {
      if (phase === "before" && call.op === "lstat" && call.path === "/m/skills/note/SKILL.md") {
        phase = "swapped";
        volume.remove("/m/skills/note").link("/m/skills/note", "/outside/note");
      } else if (phase === "swapped" && call.op === "close") {
        phase = "restored";
        volume.remove("/m/skills/note").alias("/m/skills/note", "/m/.restore");
      }
    };
    volume.alias("/m/.restore", "/m/skills/note");
    expect(await failure(tree.packageAt("skills/note", "skill"))).toMatchObject({ detail: { reason: "changed-during-read" } });
    expect(phase).toBe("restored");
  });
});

describe("names and skipped entries (§18.4.5)", () => {
  it("skips .git/, .DS_Store, ._*, Thumbs.db and desktop.ini without reading them", async () => {
    const volume = new FakeVolume("darwin")
      .file("/m/skills/note/SKILL.md", "skill\n")
      .file("/m/skills/note/.git/config", "[core]\nfsmonitor = evil\n")
      .file("/m/skills/note/.DS_Store", "x")
      .file("/m/skills/note/._SKILL.md", "x")
      .file("/m/skills/note/Thumbs.db", "x")
      .file("/m/skills/note/desktop.ini", "x");
    const tree = await treeOf(volume, "/m");
    const pkg = await tree.packageAt("skills/note", "skill");
    expect(pkg.files.map((file) => file.path)).toEqual(["SKILL.md"]);
    expect(volume.calls.some((call) => /\.git|DS_Store|\._|Thumbs|desktop\.ini/u.test(call.path))).toBe(false);
  });

  it("digests an NFD name as NFC, and refuses two names equal after NFC", async () => {
    const nfd = "Cafe\u0301.md";
    const nfc = "Caf\u00e9.md";
    const decomposed = new FakeVolume("linux").file("/m/skills/note/SKILL.md", "s").file(`/m/skills/note/${nfd}`, "menu");
    const composed = new FakeVolume("linux").file("/m/skills/note/SKILL.md", "s").file(`/m/skills/note/${nfc}`, "menu");
    const a = await (await treeOf(decomposed, "/m")).packageAt("skills/note", "skill");
    const b = await (await treeOf(composed, "/m")).packageAt("skills/note", "skill");
    expect(a.files.map((file) => file.path)).toContain(nfc);
    expect(a.treeSha256).toBe(b.treeSha256);

    const both = new FakeVolume("linux").file("/m/skills/note/SKILL.md", "s").file(`/m/skills/note/${nfd}`, "1").file(`/m/skills/note/${nfc}`, "2");
    expect(await failure((await treeOf(both, "/m")).packageAt("skills/note", "skill"))).toMatchObject({ code: "CONTENT_RULE_VIOLATION", detail: { reason: "case-collision" } });
  });

  it("refuses a device, socket or FIFO as special-file, and lists a plugin's other top-level entries as not installed", async () => {
    const special = new FakeVolume("linux").file("/m/skills/note/SKILL.md", "s").special("/m/skills/note/fifo");
    expect(await failure((await treeOf(special, "/m")).packageAt("skills/note", "skill"))).toMatchObject({ detail: { reason: "special-file", path: "skills/note/fifo" } });

    const plugin = new FakeVolume("linux")
      .file("/m/plugins/alpha/plugin.json", "{}")
      .file("/m/plugins/alpha/dist/index.js", "x", { executable: true })
      .file("/m/plugins/alpha/src/index.ts", "x")
      .file("/m/plugins/alpha/package.json", "{}")
      .file("/m/plugins/alpha/node_modules/a/index.js", "x");
    const pkg = await (await treeOf(plugin, "/m")).packageAt("plugins/alpha", "plugin");
    expect(pkg.files.map((file) => [file.path, file.executable])).toEqual([["dist/index.js", true], ["plugin.json", false]]);
    expect(pkg.notInstalled).toEqual(["node_modules/", "package.json", "src/"]);
    expect(plugin.paths("open").some((path) => path.includes("/src/") || path.includes("node_modules"))).toBe(false);
  });
});

describe("a link into a skipped entry (§18.4.5)", () => {
  /** Allow component lstat for spelling; reject reads or enumeration beneath .git. */
  const beneath = (volume: FakeVolume, dir: string) => volume.calls.filter((call) => call.path.startsWith(dir) && call.op !== "lstat");

  it("refuses a link whose target lies in .git as link-to-skipped, and never opens or lists anything there", async () => {
    const volume = new FakeVolume("linux").file("/m/SKILL.md", "skill\n").file("/m/.git/config", "PRIVATE CONFIG\n").link("/m/config.md", ".git/config");
    const tree = await treeOf(volume, "/m");
    const error = await failure(tree.packageAt("", "skill"));
    expect(error).toMatchObject({ code: "CONTENT_RULE_VIOLATION", detail: { reason: "link-to-skipped", path: "config.md", target: ".git" } });
    expect(beneath(volume, "/m/.git")).toEqual([]);
    expect(JSON.stringify(error)).not.toContain("PRIVATE CONFIG");
  });

  it("knows the skipped entry under another spelling: a case variant, a Windows 8.3 alias", async () => {
    const insensitive = new FakeVolume("darwin", { caseSensitive: false })
      .file("/m/SKILL.md", "skill\n")
      .file("/m/.git/config", "PRIVATE CONFIG\n")
      .link("/m/config.md", ".GIT/config");
    expect(await failure((await treeOf(insensitive, "/m")).packageAt("", "skill"))).toMatchObject({ detail: { reason: "link-to-skipped", path: "config.md" } });
    expect(beneath(insensitive, "/m/.git").concat(beneath(insensitive, "/m/.GIT"))).toEqual([]);

    const short = new FakeVolume("win32", { drives: { "C:": "\\Device\\HarddiskVolume3" } })
      .file("C:\\m\\SKILL.md", "skill\n")
      .file("C:\\m\\.git\\config", "PRIVATE CONFIG\n")
      .shortName("C:\\m\\GIT~1", "C:\\m\\.git")
      .link("C:\\m\\config.md", "GIT~1\\config");
    expect(await failure((await treeOf(short, "C:\\m")).packageAt("", "skill"))).toMatchObject({ detail: { reason: "link-to-skipped", path: "config.md", target: ".git" } });
    expect(short.calls.filter((call) => /\\(?:\.git|GIT~1)\\/iu.test(call.path))).toEqual([]);
  });

  it("finds nothing at a path that names a skipped entry: an index cannot point into .git either", async () => {
    const volume = new FakeVolume("linux").file("/m/marketplace.json", "{}").file("/m/.git/config", "PRIVATE CONFIG\n");
    const tree = await treeOf(volume, "/m");
    await expect(tree.readFile(".git/config", 1024)).resolves.toBeNull();
    expect(beneath(volume, "/m/.git")).toEqual([]);
  });
});

describe("a path that names a file (§18.4.1 stage 4)", () => {
  it("resolves marketplace.json to its folder and refuses any other file name as not a folder", async () => {
    const volume = new FakeVolume("linux").file("/m/marketplace.json", "{}").file("/m/catalog.json", "{}");
    expect(await resolveFolderRoot("/m/marketplace.json", "linux", volume, false)).toMatchObject({ path: "/m" });
    expect(await failure(resolveFolderRoot("/m/catalog.json", "linux", volume, false)))
      .toMatchObject({ code: "SOURCE_LOCAL_UNREADABLE", detail: { reason: "not-a-directory", path: "/m/catalog.json" } });
  });
});

describe("paths on another computer beneath the root (§18.4.1 stage 4)", () => {
  it("stops before touching an automount path under an unconfirmed root", async () => {
    const volume = new FakeVolume("linux").file("/SKILL.md", "skill\n").file("/net/files/m/notes.md", "remote\n");
    const tree = await treeOf(volume, "/");
    const error = await failure(tree.packageAt("", "skill"));
    expect(error).toMatchObject({ code: "SOURCE_CONFIRMATION_REQUIRED", detail: { reason: "network-folder", path: "/" } });
    expect(volume.calls.filter((call) => call.path.startsWith("/net"))).toEqual([]);
  });

  it("refuses a relative link from a confirmed share to another server as link-to-network, with no call on that server", async () => {
    const volume = new FakeVolume("linux")
      .file("/net/files/m/SKILL.md", "skill\n")
      .file("/net/other/notes.md", "other server\n")
      .link("/net/files/m/notes.md", "../../other/notes.md");
    const tree = await treeOf(volume, "/net/files/m", true);
    expect(await failure(tree.packageAt("", "skill"))).toMatchObject({ detail: { reason: "link-to-network", path: "notes.md", target: "../../other/notes.md" } });
    expect(volume.calls.filter((call) => call.path.startsWith("/net/other"))).toEqual([]);
  });
});

describe("Agent Plugin package capture", () => {
  const packageTree = async (volume: FakeVolume, path: string) => new FolderTree({
    fs: volume, platform: volume.platform, root: await resolveFolderRoot(path, volume.platform, volume, false),
    readAt: AT, limits: TEST_FOLDER_LIMITS, networkConsented: false,
  });

  it("captures contained aliases and records refusals without opening outside targets", async () => {
    const volume = new FakeVolume("linux")
      .file("/m/plugin.json", "{}")
      .file("/m/skills/z/SKILL.md", "body")
      .dir("/m/skills/a/SKILL.md")
      .link("/m/skills/b", "z")
      .link("/m/skills/c/SKILL.md", "/outside/sentinel")
      .link("/m/skills/z/references/no.md", "missing")
      .file("/outside/sentinel", "outside");
    const { files, evidence } = await (await packageTree(volume, "/m")).readAgentPluginPackage("");
    expect(text(files)).toEqual({ "plugin.json": "{}", "skills/b/SKILL.md": "body", "skills/z/SKILL.md": "body" });
    expect(evidence).toEqual({
      directories: ["skills", "skills/a", "skills/a/SKILL.md", "skills/b", "skills/c", "skills/z"],
      omissions: [
        { path: "skills/b/references/no.md", kind: "link", reason: "unproved-link" },
        { path: "skills/c/SKILL.md", kind: "link", reason: "link-outside-folder" },
        { path: "skills/z/references/no.md", kind: "link", reason: "unproved-link" },
      ],
    });
    expect(volume.calls.filter(({ op, path }) => path.startsWith("/outside") && op !== "lstat")).toEqual([]);
    expect(volume.paths("open").sort()).toEqual(["/m/plugin.json", "/m/skills/z/SKILL.md"]);
  });

  it.each([
    ["/m/skills", "/m/skills/late/SKILL.md"],
    ["/m/skills/empty", "/m/skills/empty/.DS_Store"],
  ])("refuses a child added after listing %s", async (parent, child) => {
    const volume = new FakeVolume("linux").file("/m/plugin.json", "{}").dir("/m/skills/empty");
    const tree = await packageTree(volume, "/m");
    const list = volume.readdir.bind(volume);
    let changed = false;
    volume.readdir = async (path) => {
      const names = await list(path);
      if (path === parent && !changed) {
        volume.dir(child);
        changed = true;
      }
      return names;
    };
    await expect(tree.readAgentPluginPackage("")).rejects.toMatchObject({
      code: "SOURCE_LOCAL_UNREADABLE", detail: { reason: "changed-during-read" },
    });
    expect(changed).toBe(true);
  });

  it("refuses a replacement directory with the same child names", async () => {
    const volume = new FakeVolume("linux").file("/m/plugin.json", "{}").dir("/m/examples");
    const tree = await packageTree(volume, "/m");
    const list = volume.readdir.bind(volume);
    let changed = false;
    volume.readdir = async (path) => {
      const names = await list(path);
      if (path === "/m/examples" && !changed) {
        volume.remove(path).dir(path);
        changed = true;
      }
      return names;
    };
    await expect(tree.readAgentPluginPackage("")).rejects.toMatchObject({
      code: "SOURCE_LOCAL_UNREADABLE", detail: { reason: "changed-during-read" },
    });
    expect(changed).toBe(true);
  });

  it.each(["file", "directory"] as const)("refuses a retained file replaced by a %s before verification", async (kind) => {
    const skill = "/m/skills/a/SKILL.md";
    const volume = new FakeVolume("linux").file("/m/plugin.json", "{}").file(skill, "skill").dir("/m/skills/z");
    const tree = await packageTree(volume, "/m");
    const list = volume.readdir.bind(volume);
    let changed = false;
    volume.readdir = async (path) => {
      const names = await list(path);
      if (path === "/m/skills/z" && !changed) {
        volume.remove(skill);
        if (kind === "file") volume.file(skill, "skill");
        else volume.dir(skill);
        changed = true;
      }
      return names;
    };
    await expect(tree.readAgentPluginPackage("")).rejects.toMatchObject({
      code: "SOURCE_LOCAL_UNREADABLE", detail: { reason: "changed-during-read" },
    });
    expect(changed).toBe(true);
  });

  it("refuses a child added just after the second enumeration snapshots its names", async () => {
    const parent = "/m/skills";
    const volume = new FakeVolume("linux").file("/m/plugin.json", "{}").dir(parent);
    const tree = await packageTree(volume, "/m");
    const list = volume.readdir.bind(volume);
    let rounds = 0;
    volume.readdir = async (path) => {
      const names = await list(path);
      if (path === parent && ++rounds === 2) volume.dir(`${parent}/late/SKILL.md`);
      return names;
    };
    await expect(tree.readAgentPluginPackage("")).rejects.toMatchObject({
      code: "SOURCE_LOCAL_UNREADABLE", detail: { reason: "changed-during-read" },
    });
    expect(rounds).toBeGreaterThan(2);
  });

  it("records both fixed locations on the Windows folder-kind seam", async () => {
    const volume = new FakeVolume("win32", { drives: { "C:": "\\Device\\HarddiskVolume3" } })
      .file("C:\\m\\plugin.json", "{}")
      .link("C:\\m\\skills", "C:\\elsewhere")
      .dir("C:\\m\\mcp.json");
    const { evidence } = await (await packageTree(volume, "C:\\m")).readAgentPluginPackage("");
    expect(evidence).toEqual({ directories: ["mcp.json"], omissions: [{ path: "skills", kind: "link", reason: "link-outside-folder" }] });
    expect(volume.calls.filter(({ op, path }) => path.includes("elsewhere") && op !== "lstat")).toEqual([]);
    expect(volume.paths("open")).toEqual(["C:\\m\\plugin.json"]);
  });

  it.each([["Review", "review"], ["café", "cafe\u0301"]])("refuses aliases before accepting omitted entries (%s, %s)", async (a, b) => {
    const volume = new FakeVolume("linux").link(`/m/skills/${a}`, "/outside")
      .file(`/m/skills/${b}/SKILL.md`, "body");
    await expect((await packageTree(volume, "/m")).readAgentPluginPackage("")).rejects.toThrow("collides");
    expect(volume.paths("readlink")).toEqual([]);
  });

  it("refuses an escaping manifest link", async () => {
    const volume = new FakeVolume("linux").link("/m/plugin.json", "/outside");
    await expect((await packageTree(volume, "/m")).readAgentPluginPackage("")).rejects.toMatchObject({ detail: { reason: "link-outside-folder" } });
    expect(volume.calls.filter(({ op, path }) => path.startsWith("/outside") && op !== "lstat")).toEqual([]);
  });

  it.each([
    ["direct", "", "EACCES"],
    ["indexed", "bundle", "EACCES"],
    ["direct", "", "EPERM"],
    ["indexed", "bundle", "EIO"],
  ])("keeps healthy %s payload (package %s, target error %s)", async (_kind, path, code) => {
    const pkg = path ? `/m/${path}` : "/m";
    const volume = new FakeVolume("linux")
      .file(`${pkg}/plugin.json`, "{}")
      .file(`${pkg}/server/healthy.md`, "healthy")
      .file("/unreadable/leaf.md", "outside")
      .fail("/unreadable", code)
      .link(`${pkg}/server/alias.md`, "/unreadable/leaf.md");
    const capture = await (await packageTree(volume, "/m")).readAgentPluginPackage(path);
    expect(capture.evidence.omissions).toEqual([{ path: "server/alias.md", kind: "link", reason: "link-outside-folder" }]);
    expect(text(capture.files)).toEqual({ "plugin.json": "{}", "server/healthy.md": "healthy" });
    expect(volume.calls.filter(({ path }) => path.startsWith("/unreadable"))).toEqual([{ op: "lstat", path: "/unreadable" }]);
  });

  it.each(["/m/ave-package.json", "/m/plugin.json"])("refuses an unreadable target for metadata at %s", async (slot) => {
    const volume = new FakeVolume("linux")
      .file("/unreadable/metadata.json", "{}")
      .fail("/unreadable", "EACCES")
      .link(slot, "/unreadable/metadata.json");
    await expect((await packageTree(volume, "/m")).readAgentPluginPackage("")).rejects.toMatchObject({
      code: "SOURCE_LOCAL_UNREADABLE", detail: { reason: "permission", path: "/unreadable" },
    });
  });

  it.each(["/m", "/m/server/ordinary.md"])("refuses a package when its source entry %s is unreadable", async (path) => {
    const volume = new FakeVolume("linux").file("/m/server/ordinary.md", "ordinary");
    const tree = await packageTree(volume, "/m");
    volume.fail(path, "EACCES");
    await expect(tree.readAgentPluginPackage("")).rejects.toMatchObject({
      code: "SOURCE_LOCAL_UNREADABLE", detail: { reason: "permission", path },
    });
  });

  it.each([false, true])("proves the indexed package directory identity (case sensitive: %s)", async (caseSensitive) => {
    const volume = new FakeVolume("win32", { caseSensitive, drives: { "C:": "\\Device\\HarddiskVolume3" } })
      .file("C:\\Market\\Bundle\\plugin.json", "{}")
      .file("C:\\Market\\Bundle\\server\\payload\\note.md", "contained")
      .file("C:\\Market\\sibling\\note.md", "outside package")
      .link("C:\\Market\\Bundle\\server\\alias", "\\\\?\\C:\\MARKET\\BUNDLE\\server\\payload")
      .link("C:\\Market\\Bundle\\server\\escape", "..\\..\\sibling");
    const tree = await packageTree(volume, "c:\\Market");
    const capture = await tree.readAgentPluginPackage("Bundle");
    expect(text(capture.files)["server/alias/note.md"]).toBe(caseSensitive ? undefined : "contained");
    expect(capture.evidence.omissions).toEqual([
      ...(caseSensitive ? [{ path: "server/alias", kind: "link", reason: "link-outside-folder" }] : []),
      { path: "server/escape", kind: "link", reason: "link-outside-folder" },
    ]);
    expect(volume.paths().some((path) => path.includes("sibling"))).toBe(false);
  });

  it("refuses a parent segment that escapes the package after following an intermediate link", async () => {
    const volume = new FakeVolume("linux")
      .file("/m/bundle/plugin.json", "{}")
      .file("/m/bundle/sibling/note.md", "inside package")
      .file("/m/sibling/note.md", "outside package")
      .link("/m/bundle/server/up", "..")
      .link("/m/bundle/server/leaf.md", "up/../sibling/note.md");
    const capture = await (await packageTree(volume, "/m")).readAgentPluginPackage("bundle");
    expect(capture.evidence.omissions).toContainEqual({
      path: "server/leaf.md", kind: "link", reason: "link-outside-folder",
    });
    expect(text(capture.files)["server/leaf.md"]).toBeUndefined();
    expect(volume.paths().some((path) => path.startsWith("/m/sibling"))).toBe(false);
  });

  it("refuses a relative link that replaces the indexed package directory", async () => {
    const volume = new FakeVolume("linux")
      .file("/m/bundle/plugin.json", "{}")
      .file("/m/sibling/ave-package.json", "{}");
    const tree = await packageTree(volume, "/m");
    await tree.packageKey("bundle");
    volume.remove("/m/bundle").link("/m/bundle", "sibling");

    await expect(tree.readAgentPluginPackage("bundle")).rejects.toMatchObject({
      code: "SOURCE_LOCAL_UNREADABLE", detail: { reason: "changed-during-read" },
    });
    expect(volume.paths().some((path) => path.startsWith("/m/sibling"))).toBe(false);
  });
});

describe("link fence directory identities", () => {
  const source = "C:\\Market Place";
  const pkg = `${source}\\Bundle Package`;
  const policy = "policy/revocations.json";
  const volumeOf = () => new FakeVolume("win32", {
    drives: {
      "C:": "\\Device\\HarddiskVolume3",
      "D:": "\\Device\\HarddiskVolume4",
      "E:": "\\Device\\HarddiskVolume3",
      "Z:": "\\Device\\Mup\\files\\share",
    },
  })
    .file(`${pkg}\\plugin.json`, "{}")
    .file(`${pkg}\\server\\payload\\note.md`, "package bytes")
    .file(`${source}\\rules.json`, "source bytes")
    .shortName("C:\\MARKET~1", source)
    .shortName(`${source}\\BUNDLE~1`, pkg)
    .shortName("C:\\Market Place.", source)
    .shortName(`${source}\\Bundle Package. `, pkg)
    .alias("E:\\Market Place", source);

  it.each([
    ["8.3 aliases", "C:\\MARKET~1", "BUNDLE~1"],
    ["alternate case", "C:\\MARKET PLACE", "BUNDLE PACKAGE"],
    ["extended prefix and drive case", "\\\\?\\c:\\Market Place", "Bundle Package"],
    ["device drive prefix", "\\\\.\\C:\\Market Place", "Bundle Package"],
    ["another drive letter for the same volume", "E:\\Market Place", "Bundle Package"],
    ["trailing dots and spaces", "C:\\Market Place.", "Bundle Package. "],
    ["mixed separators", "c:/Market Place", "Bundle Package/."],
  ])("admits %s in package and source fences", async (_label, targetSource, targetPackage) => {
    const volume = volumeOf()
      .link(`${pkg}\\server\\alias`, `${targetSource}\\${targetPackage}/server\\payload`)
      .link(`${source}\\policy\\revocations.json`, `${targetSource}/rules.json`);
    const tree = await treeOf(volume, source);
    const capture = await tree.readAgentPluginPackage("Bundle Package");
    expect(capture.evidence.omissions).toEqual([]);
    expect(text(capture.files)["server/alias/note.md"]).toBe("package bytes");
    expect((await tree.readPolicySlot(policy))?.toString()).toBe("source bytes");
  });

  it.each([
    ["similar sibling", "C:\\Market Place Extra", "C:\\Market Place\\Bundle Package Extra", "link-outside-folder", false],
    ["other volume", "D:\\Market Place", "D:\\Market Place\\Bundle Package", "link-outside-folder", true],
    ["UNC", "\\\\remote.example\\share", "\\\\remote.example\\share", "link-to-network", true],
    ["mapped drive", "Z:\\Market Place", "Z:\\Market Place\\Bundle Package", "link-to-network", true],
    ["remote device", "\\\\.\\Z:\\Market Place", "\\??\\UNC\\remote.example\\share", "link-to-network", true],
  ])("refuses %s in package and source fences", async (_label, targetSource, targetPackage, reason, noProbe) => {
    const volume = volumeOf()
      .file("C:\\Market Place Extra\\rules.json", "outside")
      .file(`${pkg} Extra\\note.md`, "outside")
      .link(`${pkg}\\server\\alias`, targetPackage)
      .link(`${source}\\policy\\revocations.json`, `${targetSource}\\rules.json`);
    const tree = await treeOf(volume, source, true);
    const capture = await tree.readAgentPluginPackage("Bundle Package");
    expect(capture.evidence.omissions).toEqual([{ path: "server/alias", kind: "link", reason }]);
    expect(text(capture.files)["server/alias/note.md"]).toBeUndefined();
    await expect(tree.readPolicySlot(policy)).rejects.toMatchObject({ detail: { reason } });
    const outside = volume.calls.filter(({ path }) => / Extra|[DZ]:|remote\.example/iu.test(path));
    expect(outside.filter(({ op }) => op !== "queryDosDevice" && (noProbe || op !== "lstat"))).toEqual([]);
  });
});
