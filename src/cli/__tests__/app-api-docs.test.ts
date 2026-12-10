// `ave guide` and `ave skills` print the docs shipped with Ave; they need no running app.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { APP_API_DOCS_DIR, generateAppApiDocs } from "../../../scripts/lib/app-api-docs.js";
import { APP_API_DOC_TOPICS, APP_COMMANDS } from "../../contract/app-commands.js";
import { appApiDocsRoot } from "../app-api-docs.js";
import { CLI_DOC_COMMANDS, CLI_EXIT_OK, CLI_EXIT_REFUSED, CLI_EXIT_USAGE, cliHelp, runCli } from "../commands.js";

const ROOT = resolve(import.meta.dirname, "../../../resources/app-api");
// The committed docs equal the generated ones (test/scripts/app-api-docs.test.ts), so the CLI must print exactly these.
const GENERATED = new Map(generateAppApiDocs().map((doc) => [doc.path, doc.text]));
const file = (path: string): string | undefined => GENERATED.get(`${APP_API_DOCS_DIR}/${path}`);

async function cli(argv: string[], docsRoot = ROOT) {
  const connect = vi.fn(async () => null);
  const output = await runCli(argv, { connect, docsRoot });
  expect(connect).not.toHaveBeenCalled();
  return { ...output, stdout: output.stdout.replace(/\r\n/g, "\n") };
}

describe("ave guide and ave skills", () => {
  it("prints the guide, and a topic's doc by name", async () => {
    expect(await cli(["guide"])).toEqual({ stdout: file("guide.md"), stderr: "", exitCode: CLI_EXIT_OK });
    for (const topic of APP_API_DOC_TOPICS) {
      expect(await cli(["guide", topic.name])).toEqual({ stdout: file(`skills/${topic.name}.md`), stderr: "", exitCode: CLI_EXIT_OK });
      expect(await cli(["skills", "show", topic.name])).toEqual({ stdout: file(`skills/${topic.name}.md`), stderr: "", exitCode: CLI_EXIT_OK });
    }
  });

  it("lists every skill doc with the name and description from its frontmatter", async () => {
    const result = await cli(["skills", "list"]);
    expect(result.exitCode).toBe(CLI_EXIT_OK);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^NAME\s+DESCRIPTION$/);
    expect(lines.slice(1).map((line) => line.split(/\s{2,}/))).toEqual(APP_API_DOC_TOPICS.map((topic) => {
      const front = /^---\nname: (.*)\ndescription: (.*)\n---\n/.exec(file(`skills/${topic.name}.md`) ?? "");
      return [front?.[1], front?.[2]];
    }));
  });

  it("refuses an unknown topic or name, or a path, as a usage error that lists the topics", async () => {
    for (const argv of [["guide", "nope"], ["skills", "show", "nope"], ["guide", "../guide"], ["skills", "show", "skills/usage"], ["skills"], ["skills", "remove"], ["skills", "show"], ["guide", "usage", "extra"]]) {
      const result = await cli(argv);
      expect(result.exitCode, argv.join(" ")).toBe(CLI_EXIT_USAGE);
      expect(result.stdout, argv.join(" ")).toBe("");
      expect(result.stderr, argv.join(" ")).toMatch(/^error: /);
    }
    expect((await cli(["guide", "nope"])).stderr).toContain(APP_API_DOC_TOPICS.map((topic) => topic.name).join(", "));
  });

  it("says the docs are missing when Ave's resources do not have them", async () => {
    const result = await cli(["guide"], join(ROOT, "missing"));
    expect(result).toMatchObject({ stdout: "", exitCode: CLI_EXIT_REFUSED });
    expect(result.stderr).toMatch(/docs are not installed/);
  });

  it("lists guide and skills in the top-level help, from the same metadata", () => {
    const help = cliHelp("ave");
    for (const command of CLI_DOC_COMMANDS) expect(help).toContain(`ave ${command.words}`);
    expect(help).toContain(CLI_DOC_COMMANDS[0].summary);
  });

  it("never shadows a table command", () => {
    const words = new Set(CLI_DOC_COMMANDS.map((command) => command.words.split(" ")[0]));
    for (const spec of APP_COMMANDS) expect(words.has(spec.domain), spec.id).toBe(false);
  });

  it("finds the docs in the checkout when not packaged", () => {
    expect(existsSync(join(appApiDocsRoot(), "guide.md"))).toBe(true);
  });
});
