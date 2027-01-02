// The kept text of an accepted hook is shown, never judged by: these rows hold both halves.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KEPT_TEXT_FILE_BYTES, KEPT_TEXT_HOOK_BYTES, readAcceptedText, readHookText } from "../hook-accepted-text.js";
import { acceptHookTrust, listHookTrustState, type HookTrustRow } from "../hook-trust-commands.js";

describe("the text of an accepted hook", () => {
  let root: string, hooksDir: string, lockfilePath: string, opts: { hooksDir: string; disabledDir: string; lockfilePath: string };
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "ave-hook-text-")));
    hooksDir = join(root, "hooks");
    mkdirSync(hooksDir, { recursive: true, mode: 0o700 });
    lockfilePath = join(hooksDir, ".lockfile.json");
    opts = { hooksDir, disabledDir: join(hooksDir, ".disabled"), lockfilePath };
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const script = (name: string, text: string | Buffer) => writeFileSync(join(hooksDir, name), text, { mode: 0o700 });
  const active = (name: string): HookTrustRow => {
    const row = listHookTrustState(opts).active.find((item) => item.fileName === name);
    if (!row) throw new Error(`no row for ${name}`);
    return row;
  };
  const accepted = (name: string) => JSON.parse(readFileSync(lockfilePath, "utf8")).hooks.find((hook: { fileName: string }) => hook.fileName === name) as { sha256: string };
  const keptFiles = () => existsSync(join(hooksDir, ".accepted-text")) ? readdirSync(join(hooksDir, ".accepted-text")) : [];

  it("is kept in the step that accepts the hook, and a later change shows then and now", async () => {
    script("pre-guard.sh", "#!/bin/sh\nexit 0\n");
    expect(active("pre-guard.sh").change).toBeUndefined();
    expect((await acceptHookTrust("pre-guard.sh", opts)).ok).toBe(true);
    expect(readAcceptedText(lockfilePath, undefined, "pre-guard.sh", accepted("pre-guard.sh").sha256)).toEqual([{ name: "pre-guard.sh", text: "#!/bin/sh\nexit 0\n" }]);
    expect(active("pre-guard.sh")).toMatchObject({ state: "trusted" });
    expect(active("pre-guard.sh").change).toBeUndefined();
    // The kept text has the rights of the list it stands beside: its owner only.
    if (process.platform !== "win32") {
      expect(statSync(join(hooksDir, ".accepted-text")).mode & 0o777).toBe(0o700);
      expect(statSync(join(hooksDir, ".accepted-text", keptFiles()[0] ?? "")).mode & 0o777).toBe(statSync(lockfilePath).mode & 0o777);
      expect(statSync(lockfilePath).mode & 0o777).toBe(0o600);
    }

    script("pre-guard.sh", "#!/bin/sh\necho checked\nexit 0\n");
    expect(active("pre-guard.sh")).toMatchObject({ state: "changed", change: { compared: true,
      files: [{ name: "pre-guard.sh", before: "#!/bin/sh\nexit 0\n", after: "#!/bin/sh\necho checked\nexit 0\n" }] } });

    // Accepting the changed hook keeps the new text in place of the old one.
    expect((await acceptHookTrust("pre-guard.sh", opts)).ok).toBe(true);
    expect(readAcceptedText(lockfilePath, undefined, "pre-guard.sh", accepted("pre-guard.sh").sha256)).toEqual([{ name: "pre-guard.sh", text: "#!/bin/sh\necho checked\nexit 0\n" }]);
    expect(keptFiles()).toHaveLength(1);
  });

  it.each([
    ["missing", (path: string) => rmSync(path)],
    ["damaged", (path: string) => writeFileSync(path, "{")],
    ["of another acceptance", (path: string) => writeFileSync(path, JSON.stringify({ schemaVersion: 1, sha256: "0".repeat(64), files: [{ name: "pre-guard.sh", text: "planted\n" }] }))],
    ["of another shape", (path: string) => writeFileSync(path, JSON.stringify({ schemaVersion: 1, sha256: "0".repeat(64), files: "planted" }))],
  ])("a kept text that is %s changes no state and only leaves no difference to show", async (_name, spoil) => {
    script("pre-guard.sh", "#!/bin/sh\nexit 0\n");
    await acceptHookTrust("pre-guard.sh", opts);
    const [kept] = keptFiles();
    if (!kept) throw new Error("no kept text");
    const sound = listHookTrustState(opts);
    spoil(join(hooksDir, ".accepted-text", kept));
    // Still accepted: the hash in the list decides, whatever the kept text says.
    expect(listHookTrustState(opts)).toEqual(sound);
    expect(active("pre-guard.sh").state).toBe("trusted");

    script("pre-guard.sh", "#!/bin/sh\nexit 1\n");
    const row = active("pre-guard.sh");
    expect(row.state).toBe("changed");
    expect(row.change).toEqual({ compared: false, files: [{ name: "pre-guard.sh", after: "#!/bin/sh\nexit 1\n" }] });
    expect(JSON.stringify(row)).not.toContain("planted");
  });

  it("keeps text only, within 64 KB a file and 256 KB a hook, and no secret part of an address", () => {
    script("pre-big.sh", `#!/bin/sh\n${"#".repeat(KEPT_TEXT_FILE_BYTES)}\n`);
    script("pre-binary.sh", Buffer.from([0x23, 0x21, 0x00, 0xff]));
    script("pre-latin.sh", Buffer.from([0x23, 0x21, 0xe9, 0x0a]));
    script("pre-hook.sh", "#!/bin/sh\ncurl -s https://hooks.example.com/T0KEN/run?key=secret\n");
    const text = (name: string) => readHookText({ path: join(hooksDir, name), fileName: name })?.files;
    expect(text("pre-big.sh")).toEqual([{ name: "pre-big.sh", omitted: "too-large" }]);
    expect(text("pre-binary.sh")).toEqual([{ name: "pre-binary.sh", omitted: "not-text" }]);
    expect(text("pre-latin.sh")).toEqual([{ name: "pre-latin.sh", omitted: "not-text" }]);
    expect(text("pre-hook.sh")).toEqual([{ name: "pre-hook.sh", text: "#!/bin/sh\ncurl -s https://hooks.example.com/…\n" }]);
    expect(readHookText({ path: join(hooksDir, "pre-gone.sh"), fileName: "pre-gone.sh" })).toBeUndefined();

    // A hooks.json and the files it starts share the hook's 256 KB: what no longer fits is named, not shown.
    const part = "x".repeat(KEPT_TEXT_FILE_BYTES - 16);
    for (const name of ["a.sh", "b.sh", "c.sh", "d.sh", "e.sh"]) script(name, `#!/bin/sh\n# ${part}\n`);
    writeFileSync(join(hooksDir, "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ hooks: ["a.sh", "b.sh", "c.sh", "d.sh", "e.sh"].map((name) => ({ type: "command", command: [join(hooksDir, name)] })) }] } }));
    const config = readHookText({ path: join(hooksDir, "hooks.json"), fileName: "hooks.json" });
    expect(config?.files.map((file) => [file.name, file.omitted ?? "text"])).toEqual([["hooks.json", "text"], ["a.sh", "text"], ["b.sh", "text"], ["c.sh", "text"], ["d.sh", "too-large"], ["e.sh", "too-large"]]);
    expect(config?.files.reduce((sum, file) => sum + Buffer.byteLength(file.text ?? ""), 0)).toBeLessThanOrEqual(KEPT_TEXT_HOOK_BYTES);
  });
});
