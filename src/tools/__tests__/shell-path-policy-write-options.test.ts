import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { inspectPosixShellPermissionPaths } from "../shell-path-policy.js";

withSourceHostResources();

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "write-options-")));
  mkdirSync(join(root, ".git", "hooks"), { recursive: true });
});
afterEach(async () => { await cleanupTmpDir(root); });

const inspect = (command: string) => inspectPosixShellPermissionPaths(command, root);
const written = (command: string) => inspect(command).paths.filter(({ effect }) => effect === "write")
  .map(({ lexical }) => lexical.replaceAll("\\", "/").slice(root.length + 1));

describe("files that command options name", () => {
  it.each([
    ["sed -n '/x/Iw .git/config' f", ".git/config"],
    ["sed -ne p -ne 'w .git/config' f", ".git/config"],
    ["sed -l 5 'w .git/config' f", ".git/config"],
    ["sed -i '' 'w .git/config' f", ".git/config"],
    ["sed -e '1c\\' -e 'w .git/config' f", ".git/config"],
    ["sed -e 'a\\' -e 's/a/b\\' -e 'c/w .git/config' f", ".git/config"],
    ["sed -z 'w .git/config' -e p f", ".git/config"],
    ["sed $'w .git/config\\nF1' -e p f", ".git/config"],
    ["sed -e 's/a/\\' -e 'w .git/config' -e '/' f", ".git/config"],
    ["tree -R .git/hooks", ".git/hooks/00Tree.html"],
    ["sed -i '3a\\\ne' .git/config", ".git/config"],
    ["sed -i '3a\\\ntext\nw .git/config' f", ".git/config"],
    ["sed -i.bak 's/a/b/' .git/config", ".git/config"],
    ["sed -Ei 's/a/b/' .git/config", ".git/config"],
    ["sort -o .git/config f", ".git/config"],
    ["sort -uo .git/config f", ".git/config"],
    ["sort -uo.git/config f", ".git/config"],
    ["sort --outp=.git/config f", ".git/config"],
    ["sort --outp .git/config f", ".git/config"],
    ["tree -o .git/config", ".git/config"],
    ["tree -ao .git/config", ".git/config"],
    ["tree -oa .git/config", ".git/config"],
    ["tree -Lo 2 .git/config", ".git/config"],
    ["tree -Io x .git/config", ".git/config"],
    ["file -C -m .git/hooks/magic", ".git/hooks/magic.mgc"],
    ["file -bCm .git/hooks/magic", ".git/hooks/magic.mgc"],
    ["file --compile --magic-file=.git/hooks/magic", ".git/hooks/magic.mgc"],
    ["cd .git/hooks && file -C -m ../../magic", ".git/hooks/magic.mgc"],
    ["cd .git/hooks && file -C", ".git/hooks/magic.mgc"],
  ])("reports the target of %s", (command, target) => {
    expect(written(command)).toContain(target);
  });

  it.each([
    "sort --files0-from=.git/list", "sort --files0-from .git/list", "sort --files0=.git/list", "sort --files0-f .git/list", "file -f .git/list",
    "file -bf .git/list", "file -f.git/list", "file --files-from=.git/list", "tree --fromfile .git/list", "wc --files0-from=.git/list",
    "du --files0-from=.git/list", "find -files0-from .git/list",
  ])("reports the list that %s reads", (command) => {
    const read = inspect(command).paths.filter(({ effect }) => effect === "read").map(({ lexical }) => lexical.replaceAll("\\", "/"));
    expect(read).toContain(`${root.replaceAll("\\", "/")}/.git/list`);
    expect(written(command)).toEqual([]);
  });

  it.each([
    "sed -n '1,20p' f", "sed -e 's/a/b/' -e 's/c/d/' f g", "sort -u f", "sort -k2 -n f", "sort -t , -k 2 f", "sort -- f", "tree -L 2 src", "tree -I node_modules",
    "file -b f", "file --mime-type f", "file -m magic f", "sort -t, -k2 \"$NAME\"", "tree \"$NAME\"", "file \"$NAME\"",
  ])("reports no write for %s", (command) => {
    expect(written(command)).toEqual([]);
    expect(inspect(command).unknownProtectedWrite).toBeUndefined();
  });

  it.each([
    "sed --exp='w .git/config' f", "sed p f --exp='w .git/config'", "sed '/x/ Iw .git/config' f", "sed -i.bak 's/a/b/' \"$NAME\"",
    "sort -o \"$NAME\" f", "sort -uo \"$NAME\" f", "sort --outp \"$NAME\" f", "tree -o \"$NAME\"", "tree -ao \"$NAME\"", "file -C -m \"$NAME\"",
  ])("reports an unknown write target for %s", (command) => {
    expect(inspect(command).unknownProtectedWrite).toEqual(expect.any(String));
  });
});
