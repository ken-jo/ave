import type { LocalContentOrigin } from "./local-content-origin.js";
/** Duplicate font families fail installation; corrupt ledgers apply the first claimant deterministically. */
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { bindAveHomeAuthority, publishAveHomeAuthority } from "../../shared/ave-home-authority.js";
import { MarketplaceError } from "../errors.js";
import {
  contentAssetUrl,
  installedFontStack,
  type BrokenContentView,
  type InstalledContentView,
  type InstalledFontView,
} from "../../shared/installed-content.js";
import type { ContentKind } from "./rules.js";
import type { ParsedContent } from "./kinds.js";
import type { LedgerEntry } from "./ledger.js";
import type { BrokenContent, ContentStore, LoadedContent } from "./store.js";
import { revocationRegistry } from "../../plugins/revocation/revocation-registry.js";
import { parseAgentPluginRoutineTemplates } from "./agent-plugin-components.js";
import type { AgentPluginRoutineTemplate } from "../../shared/agent-plugin-routine-template.js";
import type { LocalReceiptScope } from "../../plugins/plugin-contribution-trust.js";
import type { WindowsExtensionLocalEvidence, WindowsExtensionProject } from "../../permissions/windows-extension-launch.js";

const FONT_TYPES: Readonly<Record<string, string>> = { woff2: "font/woff2", woff: "font/woff", truetype: "font/ttf", opentype: "font/otf" };

function revocationReason(kind: ContentKind, name: string, version: string, authoredVersion?: string | null, sourceId?: string): string | null {
  const decision = revocationRegistry.evaluate(kind, name, version, sourceId, authoredVersion);
  return decision.kind === "block" ? `revoked by ${decision.sourceId}: ${decision.reason}` : null;
}

export function installedContentRevocation(entry: LedgerEntry, revoked = revocationReason): string | null {
  return entry.origin.sourceId === null ? null : revoked(entry.kind, entry.name, entry.version, entry.origin.authoredVersion, entry.origin.sourceId);
}

export interface ServedContentFile {
  path: string;
  contentType: string;
}

export interface InstalledInstruction {
  kind: "skill" | "agent";
  name: string;
  dir: string;
}

export interface InstalledAgentPlugin {
  localOrigin?: LocalContentOrigin;
  name: string;
  version: string;
  content: Extract<ParsedContent, { kind: "agent-plugin" }>;
}

export interface LocalExecutionAuthority {
  sourceId: string;
  receiptScope: LocalReceiptScope;
  signal: AbortSignal;
  launchReason: "reload" | "component-approval";
  source: "linked" | "discovered" | "studio";
  scope: "profile" | "project";
  workspace?: string;
  project?: WindowsExtensionProject;
  refreshPolicy(): Promise<void>;
  isCurrent(workspace?: string): boolean;
  assertStart(): void;
  assertReconnect(): void;
  componentDir(kind: "hook" | "mcp", id: string): string;
  componentLaunchEvidence(kind: "hook" | "mcp", id: string): WindowsExtensionLocalEvidence;
}

export interface InstalledAgentPluginRuntime extends InstalledAgentPlugin {
  dir: string;
  generationId: string;
  publisher?: string;
  localExecution?: LocalExecutionAuthority;
}

export class InstalledContentService {
  private view: InstalledContentView = { fonts: [], routineTemplates: [], broken: [] };
  private served = new Map<string, ServedContentFile>();
  private instructions: InstalledInstruction[] = [];
  private agentPlugins: InstalledAgentPlugin[] = [];
  private agentPluginRuntime: InstalledAgentPluginRuntime[] = [];

  /** Revoked bound versions remain listed as broken and are never applied. */
  constructor(
    private readonly store: ContentStore,
    private readonly assetToken: string,
    private readonly revoked = revocationReason,
  ) {}

  async reload(): Promise<InstalledContentView> {
    const prepared = await this.prepareReload();
    publishAveHomeAuthority(bindAveHomeAuthority(), () => {
      if (process.platform === "win32") prepared.validate();
      prepared.publish();
    });
    return this.installed();
  }

  async prepareReload() {
    const loaded = await this.store.load();
    const expected = new Map([...loaded.loaded, ...loaded.broken].map(({ entry }) => [`${entry.kind}:${entry.name}`, entry]));
    const prepared = this.prepare(loaded);
    return { ...prepared, validate: () => {
      const current = this.store.list().filter((entry) => entry.kind !== "language");
      if (current.length !== expected.size || current.some((entry) => !isDeepStrictEqual(expected.get(`${entry.kind}:${entry.name}`), entry))) {
        throw new Error("Content selection changed during reload");
      }
      prepared.validate();
    } };
  }

  prepare({ loaded, broken }: { loaded: LoadedContent[]; broken: BrokenContent[] }) {
    const predecessor = this.view;
    const fonts: InstalledFontView[] = [];
    const routineTemplates: AgentPluginRoutineTemplate[] = [];
    const brokenViews: BrokenContentView[] = broken.map(({ entry, problem }) => ({ kind: entry.kind, name: entry.name, problem, unverified: true }));
    const served = new Map<string, ServedContentFile>();
    const instructions: InstalledInstruction[] = [];
    const agentPlugins: InstalledAgentPlugin[] = [];
    const agentPluginRuntime: InstalledAgentPluginRuntime[] = [];
    const allowed: LedgerEntry[] = [];
    const from = (item: LoadedContent) => {
      if (item.entry.origin.sourceId === null) throw new Error(`${item.entry.kind} ${item.entry.name} has no catalog source`);
      return { sourceId: item.entry.origin.sourceId, version: item.entry.version };
    };
    const refuse = (item: LoadedContent, problem: string) => brokenViews.push({ kind: item.entry.kind, name: item.entry.name, problem });

    for (const item of loaded) {
      const { content, entry, dir } = item;
      const revocation = installedContentRevocation(entry, this.revoked);
      if (revocation !== null) {
        refuse(item, revocation);
        continue;
      }
      allowed.push(entry);
      if (content.kind === "font") {
        const holder = fonts.find((font) => font.family === content.family);
        if (holder) {
          refuse(item, `${holder.name} already provides the ${content.family} family`);
          continue;
        }
        for (const face of content.faces) {
          served.set(`font/${entry.name}/${face.file}`, { path: join(dir, ...face.file.split("/")), contentType: FONT_TYPES[face.format]! });
        }
        fonts.push({
          name: entry.name,
          family: content.family,
          stack: installedFontStack(entry.name),
          faces: content.faces.map((face) => ({ url: contentAssetUrl(this.assetToken, "font", entry.name, face.file), format: face.format, weight: face.weight, style: face.style })),
          ...from(item),
        });
      } else if (content.kind === "skill" || content.kind === "agent") {
        instructions.push({ kind: content.kind, name: entry.name, dir });
      } else if (content.kind === "agent-plugin") {
        agentPlugins.push({ name: entry.name, version: entry.version, content });
        agentPluginRuntime.push({ name: entry.name, version: entry.version, content, dir, generationId: entry.origin.contentSha256,
          publisher: entry.origin.sourceId ?? undefined });
        if (content.components.routineTemplates.length > 0) {
          const path = content.references ? content.references.routines : "ai.agent-connector.ave/routines.json";
          const bytes = content.files.find((file) => file.path === path)?.data;
          if (!bytes) throw new Error(`installed agent plugin ${entry.name} is missing its routine templates`);
          const parsed = parseAgentPluginRoutineTemplates(bytes);
          if (parsed.length !== content.components.routineTemplates.length) {
            throw new Error(`installed agent plugin ${entry.name} has inconsistent routine templates`);
          }
          routineTemplates.push(...parsed.map((template) => ({
            ...template, packageName: entry.name, version: entry.version,
          })));
        }
      }
    }
    const view = { fonts, routineTemplates, broken: brokenViews };
    return {
      view, instructions, agentPlugins, agentPluginRuntime,
      validate: () => {
        if (this.view !== predecessor) throw new Error("Installed content changed during reload");
        for (const entry of allowed) {
          const revocation = installedContentRevocation(entry, this.revoked);
          if (revocation !== null) throw new MarketplaceError("PACKAGE_REVOKED", revocation);
        }
      },
      publish: () => {
        this.view = view;
        this.served = served;
        this.instructions = instructions;
        this.agentPlugins = agentPlugins;
        this.agentPluginRuntime = agentPluginRuntime;
      },
    };
  }

  installed(): InstalledContentView {
    return structuredClone(this.view);
  }

  installedInstructions(): InstalledInstruction[] {
    return this.instructions.map((item) => ({ ...item }));
  }

  installedAgentPlugins(): readonly InstalledAgentPlugin[] {
    return this.agentPlugins;
  }

  installedAgentPluginRuntime(): readonly InstalledAgentPluginRuntime[] {
    return this.agentPluginRuntime;
  }

  /** Serves only listed font faces; all other asset paths return null. */
  servedFile(kind: string, name: string, path: string): ServedContentFile | null {
    return this.served.get(`${kind}/${name}/${path}`) ?? null;
  }
}
