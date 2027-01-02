import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ParsedContent } from "../kinds.js";
import type { LedgerEntry } from "../ledger.js";
import { InstalledContentService, installedContentRevocation } from "../service.js";
import { revocationRegistry } from "../../../plugins/revocation/revocation-registry.js";
import type { BrokenContent, ContentStore, LoadedContent } from "../store.js";

const TOKEN = "t0123456789abcdef0123456789abcdef";

function entry(kind: LedgerEntry["kind"], name: string): LedgerEntry {
  return {
    kind,
    name,
    version: "1.0.0",
    origin: { sourceId: "acme", sourceOrigin: "custom", commit: "c".repeat(40), packagePath: `x/${name}`, version: "1.0.0", contentSha256: "d".repeat(64), installedAt: "2026-09-23T00:00:00.000Z" },
  };
}

const loaded = (kind: LedgerEntry["kind"], name: string, content: ParsedContent): LoadedContent => ({ entry: entry(kind, name), content, dir: `/pkgs/${kind}/${name}/1.0.0` });

function service(items: LoadedContent[], broken: BrokenContent[] = [], revoked: (kind: string, name: string, version: string) => string | null = () => null) {
  return new InstalledContentService({ load: async () => ({ loaded: items, broken }), list: () => [...items, ...broken].map(({ entry }) => entry) } as unknown as ContentStore, TOKEN, revoked);
}

async function reload(service: InstalledContentService) {
  const prepared = await service.prepareReload();
  prepared.validate();
  prepared.publish();
  return service.installed();
}

describe("installedContentRevocation", () => {
  it("uses receipt provenance when matching a rule from the selected source", () => {
    const version = `0.0.0+t${"a".repeat(64)}`;
    const base = entry("agent-plugin", "writer-plugin");
    const published: LedgerEntry = { ...base, version, origin: { ...base.origin, version } };
    const generated: LedgerEntry = { ...published, origin: { ...published.origin, authoredVersion: null } };
    const unbound: LedgerEntry = { ...generated, origin: { ...generated.origin, sourceId: null } };
    revocationRegistry.replace([{
      kind: "agent-plugin", name: base.name, sourceId: "acme", versions: ">=1.0.0",
      action: "disable", reason: "Withdrawn", at: "2026-01-01T00:00:00Z",
    }]);
    try {
      expect([published, generated, unbound].map((receipt) => installedContentRevocation(receipt)))
        .toEqual([null, "revoked by acme: Withdrawn", null]);
    } finally {
      revocationRegistry.resetForTesting();
    }
  });
});

describe("InstalledContentService", () => {
  it("publishes verified routine template fields and removes them on reload", async () => {
    const bytes = Buffer.from(JSON.stringify({ version: 1, templates: [{ id: "daily", title: "Daily draft", description: "Write it",
      trigger: "schedule", schedule: { repeat: { kind: "cron", expression: "0 9 * * *" } },
      execution: "llm-session", prePrompt: "Write the full draft", suggestedScope: { pluginIds: ["writer-extension"] } }] }));
    let items = [loaded("agent-plugin", "writer-plugin", { kind: "agent-plugin", files: [{ path: "ai.agent-connector.ave/routines.json", data: bytes }],
      components: { skills: [], mcpServers: {}, prompts: [], agents: [], routineTemplates: [{ id: "daily", title: "Daily draft", trigger: "schedule", schedule: { repeat: { kind: "cron", expression: "0 9 * * *" } }, execution: "llm-session", digest: "a".repeat(64) }], hooks: [] } })];
    const svc = new InstalledContentService({ load: async () => ({ loaded: items, broken: [] }), list: () => items.map(({ entry }) => entry) } as unknown as ContentStore, TOKEN, () => null);
    expect((await reload(svc)).routineTemplates).toMatchObject([{ packageName: "writer-plugin", version: "1.0.0", id: "daily", prePrompt: "Write the full draft", suggestedScope: { pluginIds: ["writer-extension"] } }]);
    items = [];
    expect((await reload(svc)).routineTemplates).toEqual([]);
  });

  it("builds the picker view and the files the asset scheme may serve", async () => {
    const svc = service([
      loaded("font", "harbor-sans", { kind: "font", family: "Harbor Sans", faces: [{ file: "files/Harbor Sans.woff2", format: "woff2", weight: "400", style: "normal" }] }),
      loaded("provider", "harbor-llm", { kind: "provider", preset: { providerId: "harbor-llm", label: "H", baseUrl: "https://h.example/v1", defaultModel: "m", modelOptions: ["m"], requiresApiKey: true } }),
    ], [{ entry: entry("font", "tampered"), problem: "the installed files changed after install" }]);
    const view = await reload(svc);
    expect(view.fonts[0]).toMatchObject({ family: "Harbor Sans", faces: [{ url: `ave-content://${TOKEN}/font/harbor-sans/files/Harbor%20Sans.woff2`, format: "woff2" }] });
    expect(view.fonts[0]).toMatchObject({ family: "Harbor Sans" });
    expect(view.fonts[0]!.stack.startsWith('"ave-font-harbor-sans", ')).toBe(true);
    expect(view.broken).toEqual([{ kind: "font", name: "tampered", problem: "the installed files changed after install", unverified: true }]);
    expect(svc.servedFile("font", "harbor-sans", "files/Harbor Sans.woff2")).toEqual({ path: join("/pkgs/font/harbor-sans/1.0.0", "files/Harbor Sans.woff2"), contentType: "font/woff2" });
    expect(svc.servedFile("theme", "harbor", "theme.json")).toBeNull();
    expect(svc.servedFile("font", "harbor-sans", "LICENSE")).toBeNull();
  });

  it("applies the first package that claims a font family and lists the second as broken", async () => {
    const font = (name: string): LoadedContent => loaded("font", name, { kind: "font", family: "Harbor Sans", faces: [] });
    const view = await reload(service([font("harbor-sans"), font("harbor-sans-2")]));
    expect(view.fonts.map((f) => f.name)).toEqual(["harbor-sans"]);
    expect(view.broken).toEqual([
      { kind: "font", name: "harbor-sans-2", problem: "harbor-sans already provides the Harbor Sans family" },
    ]);
  });

  it("lists a version its source revoked as broken and applies nothing from it (§10.4)", async () => {
    const skill = loaded("skill", "pdf-tools", { kind: "skill", name: "pdf-tools", description: "PDF tools" });
    const asked: string[] = [];
    const svc = service([skill], [], (kind, name, version) => {
      asked.push(`${kind}:${name}@${version}`);
      return name === "pdf-tools" ? "revoked by acme: leaks prompts" : null;
    });
    const view = await reload(svc);
    expect(asked).toEqual(["skill:pdf-tools@1.0.0"]);
    expect(view.broken).toEqual([{ kind: "skill", name: "pdf-tools", problem: "revoked by acme: leaks prompts" }]);
    expect(svc.installedInstructions()).toEqual([]);
  });
});
