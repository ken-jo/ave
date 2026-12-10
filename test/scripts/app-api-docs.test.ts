import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { APP_API_DOC_TOPICS, APP_COMMANDS, type AppCommandSpec } from "../../src/contract/app-commands.js";
import { APP_API_DOCS_DIR, CLASS_LABELS, generateAppApiDocs, PREFER_READS } from "../../scripts/lib/app-api-docs.js";
import { cliHelp, runCli } from "../../src/cli/commands.js";
import { en } from "../../src/i18n/messages/en.js";
import { SETTINGS_TAB_LABEL_KEYS } from "../../src/shared/settings-tabs.js";

const ROOT = resolve(import.meta.dirname, "../..");
const ROWS: readonly AppCommandSpec[] = APP_COMMANDS;
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8").replace(/\r\n/g, "\n");
const docs = generateAppApiDocs();
const skill = (name: string): string => read(`${APP_API_DOCS_DIR}/skills/${name}.md`);
const NOT_AVAILABLE = "## Not available through the API — ask the user to do it in Ave";

describe("app API docs", () => {
  it("are committed exactly as the command table generates them, with no extra files", () => {
    for (const { path, text } of docs) expect(read(path), path).toBe(text);
    const committed = [
      ...readdirSync(join(ROOT, APP_API_DOCS_DIR)).filter((name) => name.endsWith(".md")).map((name) => `${APP_API_DOCS_DIR}/${name}`),
      ...readdirSync(join(ROOT, APP_API_DOCS_DIR, "skills")).map((name) => `${APP_API_DOCS_DIR}/skills/${name}`),
    ].sort();
    expect(committed).toEqual(docs.map((doc) => doc.path).sort());
  });

  it("sends the user to the Settings place that turns the local API on, by the labels the app shows", async () => {
    const place = `Settings › ${en[SETTINGS_TAB_LABEL_KEYS["remote-surfaces"] as keyof typeof en]} › ${en["localApiSurfaces.localApiLabel"]}`;
    expect(read(`${APP_API_DOCS_DIR}/guide.md`)).toContain(place);
    expect(cliHelp("ave")).toContain(place);
    const unreachable = await runCli(["conversation", "list"], { connect: async () => null });
    expect(unreachable.stderr).toContain(place);
  });

  it("tells an MCP client how to run ave mcp, name its tools, read the docs and wait on a card", () => {
    const guide = read(`${APP_API_DOCS_DIR}/guide.md`);
    const section = guide.slice(guide.indexOf("## MCP server"), guide.indexOf("## Topics"));
    expect(section).toContain("`ave mcp`");
    expect(section).toContain("`ave mcp --read-only`");
    expect(section).toContain("`conversation_list`");
    expect(section).toContain("`ave://guide`");
    expect(section).toContain("`ave://skills/<topic>`");
    expect(section).toMatch(/progress/);
    expect(section).toMatch(/60-second/);
    expect(section).toContain("Cancelling the call, or closing the client, withdraws the card.");
  });

  it("names every Settings tab by the label the app shows", () => {
    const tabs = new Set(Object.values(SETTINGS_TAB_LABEL_KEYS).map((key) => en[key as keyof typeof en]));
    for (const { path, text } of docs) {
      for (const match of text.matchAll(/Settings › (.{0,40})/g)) {
        const named = [...tabs].some((label) => match[1].startsWith(label) && !/^[A-Za-z]/.test(match[1].slice(label.length)));
        expect(named, `${path}: ${match[0]}`).toBe(true);
      }
    }
  });

  it("puts every table domain in exactly one topic", () => {
    const domains = [...new Set(ROWS.map((spec) => spec.domain))].sort();
    expect(APP_API_DOC_TOPICS.flatMap((topic) => topic.domains).sort()).toEqual(domains);
  });

  it("documents every command in exactly one topic, with its class, and the app-only ones under Not available", () => {
    for (const spec of ROWS) {
      const holders = APP_API_DOC_TOPICS.filter((topic) => skill(topic.name).includes(`\`${spec.id}\``));
      expect(holders.map((topic) => topic.name), spec.id).toHaveLength(1);
      const text = skill(holders[0].name);
      if (spec.class === "app-only") {
        expect(text.slice(text.indexOf(NOT_AVAILABLE)), spec.id).toContain(`- \`${spec.id}\`: ${spec.where}`);
      } else {
        expect(text, spec.id).toContain(`**${CLASS_LABELS[spec.class]}** · \`${spec.id}\``);
        expect(text.indexOf(NOT_AVAILABLE) === -1 || text.indexOf(`\`${spec.id}\``) < text.indexOf(NOT_AVAILABLE), spec.id).toBe(true);
      }
    }
  });

  it("names no command id the table does not have", () => {
    const ids = new Set(ROWS.map((spec) => spec.id));
    const domains = [...new Set(ROWS.map((spec) => spec.domain))].join("|");
    const idLike = new RegExp(`\`((?:${domains})\\.[a-zA-Z-]+)\``, "g");
    for (const { path, text } of docs) {
      for (const match of text.matchAll(idLike)) expect(ids.has(match[1]), `${path} ${match[1]}`).toBe(true);
    }
  });

  it("gives each skill a name and when-to-use description, a quick reference and the prefer-reads rule", () => {
    for (const topic of APP_API_DOC_TOPICS) {
      const text = skill(topic.name);
      expect(text.startsWith(`---\nname: ${topic.name}\ndescription: ${topic.description}\n---\n`), topic.name).toBe(true);
      expect(text, topic.name).toContain("## Quick reference");
      expect(text, topic.name).toContain(PREFER_READS);
    }
    expect(read(`${APP_API_DOCS_DIR}/guide.md`)).toContain(PREFER_READS);
  });

  it("is English prose with no internal paths, no outside product names and extension wording", () => {
    const products = /\b(?:claude|codex|cursor|copilot|openai|anthropic|gemini|telegram|tailscale|vscode)\b/i;
    for (const { path, text } of docs) {
      expect(text, path).not.toMatch(/[ᄀ-ᇿ㄰-㆏가-힯]/u);
      expect(text, path).not.toMatch(/\b(?:src|scripts|resources|dist)\/|\.tsx?\b|[A-Za-z]:\\|~\/\.ave/);
      expect(text, path).not.toMatch(products);
      // Command words and ids stay `plugin`; the prose says extension, as Settings does.
      const prose = text.replace(/^name: .*$/m, "").replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
      expect(prose, path).not.toMatch(/\bplugins?\b/i);
    }
  });
});
