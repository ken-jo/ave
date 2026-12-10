/**
 * Installing the `ave` command writes the user's PATH and a file outside the app home, so only a click in the app's own window may
 * do it. No Local API, CLI, MCP or tailnet caller may reach these channels: they are not public, not external mutations, not an
 * app command, and no external dispatcher names them.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { APP_COMMANDS } from "../app-commands.js";
import { CHANNEL_GESTURE, CHANNELS, EXTERNAL_MUTATION_CHANNELS, isPublicChannel, PUBLIC_CHANNELS } from "../app-contract.js";

const channels = Object.values(CHANNELS.cliCommand);
// The modules that write the shim and the user PATH.
const INSTALL_MODULE = /cli-command-install|cli-command-runtime|(?:^|[\\/"'])user-path|windows-user-path/iu;
// The CLI and MCP entry, the Local API dispatch with its app-command handlers, and the tailnet surface.
const EXTERNAL_ENTRIES = [
  "src/cli/ave-cli-main.ts",
  "src/api/local-api.ts",
  "src/api/app-command-runner.ts",
  "src/api/tailnet-surface-server.ts",
  "src/main/local-api-server.ts",
];

function externalSources(): string[] {
  const found = [...sources("src/api"), ...sources("src/cli"), "src/main/local-api-server.ts"];
  expect(found.length).toBeGreaterThan(5);
  return found;
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "__tests__" ? [] : sources(path);
    return /\.tsx?$/u.test(entry.name) ? [path] : [];
  });
}

describe("ave command install channels are app-only", () => {
  it("defines the channel strings", () => {
    expect(CHANNELS.cliCommand).toEqual({
      status: "ave:cli-command:status",
      install: "ave:cli-command:install",
      remove: "ave:cli-command:remove",
    });
  });

  it("is neither public nor an external mutation", () => {
    for (const channel of channels) {
      expect((PUBLIC_CHANNELS as readonly string[]).includes(channel), channel).toBe(false);
      expect(isPublicChannel(channel), channel).toBe(false);
      expect((EXTERNAL_MUTATION_CHANNELS as readonly string[]).includes(channel), channel).toBe(false);
    }
  });

  it("requires a consumed gesture to install or remove", () => {
    expect(CHANNEL_GESTURE[CHANNELS.cliCommand.install]).toBe("required");
    expect(CHANNEL_GESTURE[CHANNELS.cliCommand.remove]).toBe("required");
  });

  it("is no app command and is named by no Local API, CLI, MCP or tailnet module", () => {
    expect(APP_COMMANDS.filter((spec) => /cli-?command|command-?install|user-?path/iu.test(spec.id))).toEqual([]);
    const naming = externalSources().filter((path) => {
      const text = readFileSync(path, "utf8");
      return /clicommand/iu.test(text) || channels.some((channel) => text.includes(channel));
    });
    expect(naming).toEqual([]);
  });

  it("is imported by no Local API, CLI, MCP or tailnet module", () => {
    const importing = externalSources().filter((path) => INSTALL_MODULE.test(readFileSync(path, "utf8")));
    expect(importing).toEqual([]);
  });

  it("is unreachable through the import graph of every external entry, app command handlers included", async () => {
    const { build } = await import("esbuild");
    const result = await build({
      absWorkingDir: process.cwd(), entryPoints: EXTERNAL_ENTRIES, outdir: ".cache/cli-command-lock-probe", write: false,
      metafile: true, bundle: true, splitting: true, format: "esm", platform: "node", packages: "external", logLevel: "silent",
    });
    expect(Object.keys(result.metafile.inputs).filter((path) => INSTALL_MODULE.test(path))).toEqual([]);
  }, 120_000);
});
