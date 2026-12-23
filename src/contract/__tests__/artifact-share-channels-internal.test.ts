/**
 * Sharing an artifact opens a public address, so only a click in the app's own window may do it. No tool, Local API, CLI, MCP or
 * tailnet caller may reach these channels or the modules behind them.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { APP_COMMANDS } from "../app-commands.js";
import { CHANNEL_GESTURE, CHANNELS, EXTERNAL_MUTATION_CHANNELS, isPublicChannel, PUBLIC_CHANNELS } from "../app-contract.js";

const channels = Object.values(CHANNELS.artifactShare);
const SHARE_MODULE = /main[\\/]artifact-share[\\/]|ngrok-tunnel|domains[\\/]artifact-share/iu;
const EXTERNAL_ENTRIES = [
  "src/cli/ave-cli-main.ts",
  "src/api/local-api.ts",
  "src/api/app-command-runner.ts",
  "src/api/tailnet-surface-server.ts",
  "src/main/local-api-server.ts",
];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "__tests__" ? [] : sources(path);
    return /\.tsx?$/u.test(entry.name) ? [path] : [];
  });
}

describe("artifact share channels are app-only", () => {
  it("is neither public, an external mutation nor an app command, and opening an address needs a gesture", () => {
    for (const channel of channels) {
      expect((PUBLIC_CHANNELS as readonly string[]).includes(channel), channel).toBe(false);
      expect(isPublicChannel(channel), channel).toBe(false);
      expect((EXTERNAL_MUTATION_CHANNELS as readonly string[]).includes(channel), channel).toBe(false);
    }
    expect(CHANNEL_GESTURE[CHANNELS.artifactShare.start]).toBe("required");
    expect(CHANNEL_GESTURE[CHANNELS.artifactShare.stopOther]).toBe("required");
    expect(APP_COMMANDS.filter((spec) => /artifact-?share|ngrok/iu.test(spec.id))).toEqual([]);
  });

  it("is used by no tool, engine, Local API, CLI, MCP or tailnet source", () => {
    const searched = [...sources("src/tools"), ...sources("src/engine"), ...sources("src/api"), ...sources("src/cli"), "src/main/local-api-server.ts"];
    expect(searched.length).toBeGreaterThan(100);
    const naming = searched.filter((path) => {
      const text = readFileSync(path, "utf8");
      return /artifactShare|artifact-share|ngrok-tunnel/u.test(text);
    });
    expect(naming).toEqual([]);
  });

  it("is unreachable through the import graph of every external entry", async () => {
    const { build } = await import("esbuild");
    const result = await build({
      absWorkingDir: process.cwd(), entryPoints: EXTERNAL_ENTRIES, outdir: ".cache/artifact-share-lock-probe", write: false,
      metafile: true, bundle: true, splitting: true, format: "esm", platform: "node", packages: "external", logLevel: "silent",
    });
    expect(Object.keys(result.metafile.inputs).filter((path) => SHARE_MODULE.test(path))).toEqual([]);
  }, 120_000);
});
