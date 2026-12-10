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
    expect(APP_COMMANDS.filter((spec) => /cli-command|command-install/u.test(spec.id))).toEqual([]);
    const external = [...sources("src/api"), ...sources("src/cli"), "src/main/local-api-server.ts"];
    expect(external.length).toBeGreaterThan(5);
    const naming = external.filter((path) => {
      const text = readFileSync(path, "utf8");
      return text.includes("cliCommand") || channels.some((channel) => text.includes(channel));
    });
    expect(naming).toEqual([]);
  });
});
