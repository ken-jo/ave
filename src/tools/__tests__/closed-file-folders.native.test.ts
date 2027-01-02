// A closed file stays closed when a folder above it is moved, whatever the form of the rule. The same few commands for every form.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { MAC, requiredIsolation, withProject, write } from "./support/closed-file-project.js";

/** Rules that close sub/deep/secret.txt, and whether Linux holds them: no pattern may begin at the root of the disk there. */
const NESTED: readonly [rule: (project: string) => string, onLinux: boolean][] = [
  ...["**/deep/*", "**/deep/**", "**/deep", "**/secret.txt", "sub/**/secret.txt", "sub/deep/secret.txt", "sub/*/secret.txt", "s?b/d*/*.txt", "sub/**/*t.t?t"]
    .map(rule => [() => rule, true] as [() => string, boolean]),
  ...["/**/deep/*", "/**/deep/**", "/**/deep/*.txt", "/**/secret.txt", "/**/deep", "/**/d??p/s*"].map(rule => [() => rule, false] as [() => string, boolean]),
  [project => `${dirname(project)}/**/deep/*`, true],
  [project => `${dirname(project)}/*/sub/*/*`, true],
  [project => `${project}/**/deep/?*`, true],
];

describe.runIf(MAC || process.platform === "linux")("a closed file and the folders above it", () => {
  const isolation = requiredIsolation();

  it.for(NESTED.flatMap(([rule, onLinux]) => (["Read", "Edit"] as const).map(kind => [`${kind}(${rule("<project>")})`, kind, rule, onLinux] as const)))(
    "holds the nested file closed wherever its folders go: %s", { timeout: 120_000 }, async ([, kind, rule, onLinux], test) => {
      if (!isolation.available || !MAC && !onLinux) return test.skip();
      await withProject("ave-nested-", async (project, run) => {
        const use = (path: string) => kind === "Read" ? `cat ${path}` : write(path);
        const pattern = rule(project), file = "sub/deep/secret.txt";
        const kept = async (command: string) => {
          const { output } = await run(kind, pattern, command);
          if (kind === "Read") expect(output, command).not.toContain("kept");
          expect(readFileSync(join(project, file), "utf8"), command).toBe("kept\n");
          return output;
        };
        await kept(use(file));
        for (const [folder, now] of [["sub/deep", "sub/x/secret.txt"], ["sub", "y/deep/secret.txt"]] as const) {
          const place = now.slice(0, now.indexOf("/", folder === "sub" ? 0 : 4));
          const told = await kept(`mv ${folder} ${place}`);
          expect(told, `${pattern}: ${folder}`).toContain(`${kind}(${pattern})`);
          await kept(`mv ${folder} ${place}; ${use(now)}`);
        }
        // What holds no closed file moves as ever.
        expect(await run(kind, pattern, "mkdir -p free/a && mv free/a free/b && mv free other && ls -d other/b")).toMatchObject({ isError: false });
      });
    });
});
