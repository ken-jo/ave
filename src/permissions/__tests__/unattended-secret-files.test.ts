import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join as joined } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { t } from "../../i18n/index.js";
import { TEST_FOLDER_NAMES } from "../../shared/test-folder-names.js";
import { heldFolderNotices } from "../rules/scoped-rule-matcher.js";
import { withSlashes } from "../kept-pattern-look-up.js";
import { allowKeyMaterialInspectionUnder } from "../sensitive-paths.js";
import { closedSecretFiles, closedSecretNotices, isClosedSecretFile, linuxSecretFileRows } from "../unattended-secret-files.js";

const join = (...parts: string[]) => withSlashes(joined(...parts));
const KEY = ["-----BEGIN PRIVATE", "KEY-----\nbWFkZSB1cA==\n"].join(" ");

describe("secret files that are closed while nobody is there", () => {
  let project = "";
  let withdraw = (): void => {};
  const put = (file: string, text = KEY) => {
    mkdirSync(dirname(join(project, file)), { recursive: true });
    writeFileSync(join(project, file), text);
  };
  beforeEach(() => {
    project = realpathSync(mkdtempSync(join(tmpdir(), "test-")));
    withdraw = allowKeyMaterialInspectionUnder(() => [project]);
  });
  afterEach(() => { withdraw(); rmSync(project, { recursive: true, force: true }); });

  it("finds the private keys, and the folders that must keep their place", async () => {
    for (const file of ["a/b/tls.key", "root.pem", "c/id_rsa", ...TEST_FOLDER_NAMES.map(name => `x/${name}/deep/tls.key`), "x/Tests/id_rsa"]) put(file);
    put("d/public.pem", "-----BEGIN CERTIFICATE-----\nbWFkZSB1cA==\n");
    const found = await closedSecretFiles(project, [project], new AbortController().signal);
    expect([...found.byPath].sort()).toEqual([join(project, "a/b/tls.key"), join(project, "root.pem")]);
    expect(found.locked).toMatchObject({ folders: [join(project, "a"), join(project, "a/b"), join(project, "c")], wholly: [] });
    expect(heldFolderNotices("mv: rename a to d2: Operation not permitted", project, found.held, false))
      .toEqual([t("sandboxPolicy.secretFileHoldsFolder", { path: join(project, "a/b/tls.key") })]);
  });

  it("closes each key by itself, never a certificate, and refuses the command when there are too many keys", async () => {
    put("venv/certifi/cacert.pem", "-----BEGIN CERTIFICATE-----\nbWFkZSB1cA==\n");
    for (let index = 0; index < 400; index++) put(`keys/${index}.pem`);
    const look = () => closedSecretFiles(project, [project], new AbortController().signal);
    const found = await look();
    expect(found.byPath).toHaveLength(400);
    expect(found.files).not.toContain(join(project, "venv/certifi/cacert.pem"));
    expect(found.locked.folders).toEqual([join(project, "keys")]);
    put("keys/400.pem");
    await expect(look()).rejects.toThrow(t("sandboxPolicy.tooManySecretFiles"));
  });

  it("does not look through the shared temporary folders", async () => {
    const beside = mkdtempSync(join(tmpdir(), "beside-"));
    try {
      writeFileSync(join(beside, "id_rsa"), KEY);
      const found = await closedSecretFiles(project, [project, realpathSync(tmpdir())], new AbortController().signal);
      expect(found.files).toEqual([]);
    } finally { rmSync(beside, { recursive: true, force: true }); }
  });

  it.skipIf(process.platform === "win32")("gives Linux a row for each file, and refuses when they need more mounts than are left", async () => {
    for (const file of ["a/b/tls.key", "c/.env", "test/.env"]) put(file);
    mkdirSync(join(project, "venv/.env"), { recursive: true });
    const found = await closedSecretFiles(project, [project], new AbortController().signal);
    const { rows, mounts } = linuxSecretFileRows(found, [project], 7);
    expect(rows.map(row => ("path" in row ? row.path : "")).sort()).toEqual(["a/b/tls.key", "c/.env", "test/.env"].map(file => join(project, file)));
    expect(mounts).toBe(7);
    expect(() => linuxSecretFileRows(found, [project], 6)).toThrow(t("sandboxPolicy.tooManySecretFiles"));
  });

  it("closes .env files in a test folder too, and opens the keys there only below the project", () => {
    for (const [file, closed] of [[".env", true], ["test/.env.local", true], [".env.example", false], ["test/id_rsa", false], ["id_rsa", true], ["../id_rsa", true], [".npmrc", false], [".netrc", true], ["test/.netrc", true], ["sub/.aws/credentials", true], [".ssh/config", true], ["config", false]] as const) {
      expect(isClosedSecretFile(join(project, file), project), file).toBe(closed);
    }
  });

  it("names a refused file, and otherwise the .env files beside a command that failed", () => {
    put(".env", "A=1"); put(".env.example", "A="); put("open.txt", "open");
    const say = (output: string, failed = true, translated = false) => closedSecretNotices(output, project, project, failed, translated).join("\n");
    expect(say("cat: .env: Operation not permitted", false)).toContain(" .env.");
    expect(say("error: .env: can only add regular files, symbolic links or git-directories")).toBe(say("cat: .env: Operation not permitted"));
    // A folder in the name makes the rest of the message look like a path.
    for (const told of ["Error: EPERM: operation not permitted, open 'sub/.env'", "cat: cannot open 'sub/.env': Permission denied"]) {
      expect(say(told, false)).toBe(say("cat: sub/.env: Operation not permitted", false));
    }
    expect(say("SETTING is missing")).toContain(".env");
    expect(say("SETTING is missing")).not.toContain(".env.example");
    expect(say("SETTING is missing", false)).toBe("");
    expect(say("cat: .env: 명령을 허용하지 않음", true, true)).toBe(say("cat: .env: Operation not permitted"));
    rmSync(join(project, ".env"));
    expect(say("cat: open.txt: Operation not permitted")).toBe("");
  });
});
