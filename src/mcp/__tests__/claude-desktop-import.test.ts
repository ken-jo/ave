/** Import parsing never throws; valid stdio entries default to no authentication. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { importFailureKind, parseClaudeDesktopConfig } from "../claude-desktop-import.js";

describe("parseClaudeDesktopConfig — happy path", () => {
  it.each([true, false])("holds out a declared confinement choice (%s)", sandboxEnabled => {
    const result = parseClaudeDesktopConfig(JSON.stringify({ mcpServers: { notes: { command: "notes", sandboxEnabled } } }));
    expect(result.entries).toEqual([]);
    expect(result.errors).toEqual([{ id: "notes", reason: "Configure confinement in Settings" }]);
  });

  it("maps a single stdio server with command+args+env", () => {
    const raw = JSON.stringify({
      mcpServers: {
        filesystem: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem", "/Users/me/Documents"],
          env: { LOG_LEVEL: "info" },
        },
      },
    });
    const result = parseClaudeDesktopConfig(raw);
    expect(result.errors).toEqual([]);
    expect(result.entries).toHaveLength(1);
    const entry = result.entries[0];
    expect(entry.id).toBe("filesystem");
    expect(entry.config).toEqual({
      id: "filesystem",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "/Users/me/Documents"],
      env: { LOG_LEVEL: "info" },
      auth: "none",
    });
    expect(entry.suspectedSecretEnvKeys).toEqual([]);
    expect(entry.warning).toBeUndefined();
  });

  it("maps multiple servers in one config", () => {
    const raw = JSON.stringify({
      mcpServers: {
        a: { command: "node", args: ["a.js"] },
        b: { command: "node", args: ["b.js"] },
      },
    });
    const result = parseClaudeDesktopConfig(raw);
    expect(result.entries.map((e) => e.id)).toEqual(["a", "b"]);
  });
});

describe("parseClaudeDesktopConfig — secret heuristic", () => {
  it("flags env keys that look like API keys", () => {
    const raw = JSON.stringify({
      mcpServers: {
        s1: {
          command: "node",
          env: {
            ANTHROPIC_API_KEY: "sk-...",
            DEBUG: "1",
            DATABASE_PASSWORD: "secret",
            LOG_LEVEL: "info",
          },
        },
      },
    });
    const result = parseClaudeDesktopConfig(raw);
    expect(result.entries[0].suspectedSecretEnvKeys.sort()).toEqual([
      "ANTHROPIC_API_KEY",
      "DATABASE_PASSWORD",
    ]);
    expect(result.entries[0].warning).toMatch(/Detected 2 env value\(s\)/);
  });

  it("does not flag secret keys with empty value (placeholder convention)", () => {
    const raw = JSON.stringify({
      mcpServers: {
        s1: { command: "node", env: { API_KEY: "" } },
      },
    });
    const result = parseClaudeDesktopConfig(raw);
    expect(result.entries[0].suspectedSecretEnvKeys).toEqual([]);
  });

  it("flags expanded set: BEARER / JWT / COOKIE / SESSION / DSN / PRIVATE / SIGNATURE / APIKEY", () => {
    const raw = JSON.stringify({
      mcpServers: {
        s1: {
          command: "node",
          env: {
            BEARER_HEADER: "abc",
            MY_JWT: "xyz",
            COOKIE_VAL: "session=1",
            SESSION_TOKEN: "s",
            SENTRY_DSN: "https://abc@sentry.io/123",
            PRIVATE_KEY: "-----BEGIN",
            SIGNATURE_PEM: "MIIB",
            APIKEY: "k",
          },
        },
      },
    });
    const result = parseClaudeDesktopConfig(raw);
    expect(result.entries[0].suspectedSecretEnvKeys.sort()).toEqual([
      "APIKEY",
      "BEARER_HEADER",
      "COOKIE_VAL",
      "MY_JWT",
      "PRIVATE_KEY",
      "SENTRY_DSN",
      "SESSION_TOKEN",
      "SIGNATURE_PEM",
    ]);
  });

  it("flags by value shape when key name is generic — JWT / GitHub PAT / OpenAI-style / Slack", () => {
    const raw = JSON.stringify({
      mcpServers: {
        s1: {
          command: "node",
          env: {
            CONFIG_A: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc-_def",
            CONFIG_B: "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
            CONFIG_C: "sk-abcdefghijklmnopqrstuvwxyz",
            CONFIG_D: "xoxb-1234567890-abcdefgh",
            BENIGN: "info",
          },
        },
      },
    });
    const result = parseClaudeDesktopConfig(raw);
    expect(result.entries[0].suspectedSecretEnvKeys.sort()).toEqual([
      "CONFIG_A",
      "CONFIG_B",
      "CONFIG_C",
      "CONFIG_D",
    ]);
  });
});

describe("parseClaudeDesktopConfig — error paths", () => {
  it("returns root-level error on invalid JSON", () => {
    const result = parseClaudeDesktopConfig("not json");
    expect(result.entries).toEqual([]);
    expect(result.errors[0]).toMatchObject({ id: "<root>", reason: expect.stringMatching(/JSON/) });
  });

  it("returns root-level error when mcpServers is missing", () => {
    const result = parseClaudeDesktopConfig("{}");
    expect(result.errors[0]).toMatchObject({ id: "<root>", reason: expect.stringMatching(/mcpServers/) });
  });

  it("collects per-entry errors without aborting the whole import", () => {
    const raw = JSON.stringify({
      mcpServers: {
        good: { command: "node", args: ["server.js"] },
        broken: { args: ["no-command"] },
        "  ": { command: "node" },
      },
    });
    const result = parseClaudeDesktopConfig(raw);
    expect(result.entries.map((e) => e.id)).toEqual(["good"]);
    expect(result.errors.map((e) => e.id).sort()).toEqual(["  ", "broken"]);
  });

  it("rejects entries with non-string args", () => {
    const raw = JSON.stringify({
      mcpServers: { s: { command: "node", args: ["ok", 123] } },
    });
    const result = parseClaudeDesktopConfig(raw);
    expect(result.entries).toEqual([]);
    expect(result.errors[0].reason).toMatch(/strings/);
  });

  it("rejects entries with non-string env values", () => {
    const raw = JSON.stringify({
      mcpServers: { s: { command: "node", env: { LEVEL: 5 } } },
    });
    const result = parseClaudeDesktopConfig(raw);
    expect(result.entries).toEqual([]);
    expect(result.errors[0].reason).toMatch(/env\.LEVEL/);
  });

  it("rejects mcpServers as array (must be object)", () => {
    const raw = JSON.stringify({ mcpServers: [{ command: "node" }] });
    const result = parseClaudeDesktopConfig(raw);
    expect(result.entries).toEqual([]);
    expect(result.errors[0].reason).toMatch(/object/);
  });
});

describe("parseClaudeDesktopConfig — output shape invariants", () => {
  it("always emits transport=stdio and auth=none", () => {
    const raw = JSON.stringify({ mcpServers: { s: { command: "node" } } });
    const entry = parseClaudeDesktopConfig(raw).entries[0];
    expect(entry.config.transport).toBe("stdio");
    expect((entry.config as { auth?: string }).auth).toBe("none");
  });

  it("trims whitespace from command and id", () => {
    const raw = JSON.stringify({
      mcpServers: {
        "  trimmed-id  ": { command: "  /usr/bin/node  " },
      },
    });
    const entry = parseClaudeDesktopConfig(raw).entries[0];
    expect(entry.id).toBe("trimmed-id");
    expect((entry.config as { command: string }).command).toBe("/usr/bin/node");
  });
});

describe("importFailureKind", () => {
  it("names the settings-file failures the renderer words, and everything else other", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ave-mcp-import-"));
    try {
      writeFileSync(join(dir, "file"), "");
      const caught = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error);
      expect(importFailureKind(await caught(readFile(join(dir, "missing.json"))))).toBe("not-found");
      expect(importFailureKind(await caught(readFile(dir)))).toBe("unreadable");
      expect(importFailureKind(await caught(mkdir(join(dir, "file"))))).toBe("other");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    for (const code of ["EACCES", "EPERM", "EROFS"]) {
      expect(importFailureKind(Object.assign(new Error(`${code}: refused`), { code }))).toBe("permission-denied");
    }
    for (const code of ["ENOTDIR", "EIO"]) {
      expect(importFailureKind(Object.assign(new Error(`${code}: unreadable`), { code }))).toBe("unreadable");
    }
    expect(importFailureKind(new SyntaxError("Unexpected token } in JSON"))).toBe("unreadable");
    expect(importFailureKind(new Error("[mcp-manager] governance refused notes"))).toBe("other");
    expect(importFailureKind("not an error")).toBe("other");
  });
});
