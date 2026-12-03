import type { LocalContentOrigin, LocalExtensionText } from "../marketplace/content/local-content-origin.js";
// Persona bodies are per-turn prompts; agent profiles and approval-gated skills have separate stores.
import { readFile, readdir, realpath } from "node:fs/promises";
import { bindAveHomeFiles } from "../shared/ave-home-authority.js";
import type { Dirent } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { createLogger } from "../lib/logger.js";
import type { InstalledAgentPlugin } from "../marketplace/content/service.js";
import type { AgentPluginTemplatePrompt } from "../shared/agent-plugin-prompt.js";
import type { ActivePluginGeneration } from "../plugins/plugin-generation-coordinator.js";
import { parsePackagePrompt } from "../marketplace/content/agent-plugin-components.js";
import { openFeatureNamespace, writeAuthorityFileAtomicAtPath } from "./storage/feature-namespace.js";
import { parseFrontmatterBlock, unquoteFrontmatterValue } from "./skill-store.js";

const log = createLogger("ave");

const LOCAL_PERSONA_PROMPT_ID = /^[a-zA-Z0-9_-]+$/;
export const PERSONA_PROMPT_ID_ALLOWLIST = /^(?:[a-zA-Z0-9_-]+|(?:agent-plugin|extension|local):[a-z][a-z0-9-]{0,62}:[a-z][a-z0-9-]{0,62})$/;
const PERSONA_PROMPT_MAX_BODY_BYTES = 8 * 1024;
const USER_PROMPTS_NAMESPACE = openFeatureNamespace("prompts", undefined, { role: "authority" });

export interface PersonaPromptFrontmatter {
  id: string;
  name: string;
  description?: string;
}

export interface PersonaPrompt {
  localOrigin?: LocalContentOrigin;
  id: string;
  name: string;
  description: string;
  systemPromptAdd: string;
  filePath: string;
  origin?: { kind: "agent-plugin" | "plugin"; package: string; version: string };
}

export interface PersonaPromptStoreOptions {
  userDir?: string;
}

export function parsePersonaPromptFrontmatter(raw: string): {
  fm: PersonaPromptFrontmatter;
  body: string;
} {
  const { fields, body } = parseFrontmatterBlock(raw);
  const fm: PersonaPromptFrontmatter = { id: "", name: "" };
  for (const [key, rawValue] of fields) {
    const val = unquoteFrontmatterValue(rawValue);
    if (key === "id") fm.id = val;
    else if (key === "name") fm.name = val;
    else if (key === "description") fm.description = val;
  }
  return { fm, body };
}

export function renderPersonaPromptFile(prompt: Pick<PersonaPrompt, "id" | "name" | "description" | "systemPromptAdd">): string {
  const lines = [
    "---",
    `id: ${prompt.id}`,
    `name: ${prompt.name}`,
  ];
  if (prompt.description.trim()) {
    lines.push(`description: ${prompt.description.trim()}`);
  }
  lines.push("---", "", prompt.systemPromptAdd.trim(), "");
  return lines.join("\n");
}

export class PersonaPromptStore {
  private readonly userDir: string;
  private localPersonas = new Map<string, PersonaPrompt>();
  private localTemplates = new Map<string, { prompt: AgentPluginTemplatePrompt; origin: LocalContentOrigin }>();
  private agentPluginPersonas = new Map<string, PersonaPrompt>();
  private agentPluginTemplates = new Map<string, AgentPluginTemplatePrompt>();
  private extensionPersonas = new Map<string, PersonaPrompt>();
  private extensionTemplates = new Map<string, AgentPluginTemplatePrompt>();

  constructor(opts: PersonaPromptStoreOptions = {}) {
    this.userDir = opts.userDir ?? USER_PROMPTS_NAMESPACE.dir;
  }

  // Replace package personas from the installed content store's verified bytes.
  setInstalledAgentPlugins(packages: readonly InstalledAgentPlugin[]): void {
    this.prepareInstalledAgentPlugins(packages)();
  }

  prepareLocalContent(packages: readonly InstalledAgentPlugin[], extensions: readonly LocalExtensionText[]): () => void {
    return this.preparePackagePrompts(packages, true, extensions);
  }

  prepareInstalledAgentPlugins(
    packages: readonly InstalledAgentPlugin[],
  ): () => void {
    return this.preparePackagePrompts(packages, false, []);
  }

  private preparePackagePrompts(
    packages: readonly InstalledAgentPlugin[], local: boolean, extensions: readonly LocalExtensionText[],
  ): () => void {
    const next = new Map<string, PersonaPrompt>();
    const nextTemplates = new Map<string, AgentPluginTemplatePrompt>();
    const origins = new Map<string, LocalContentOrigin>();
    for (const { name: packageName, version, content, localOrigin } of packages) {
      const files = new Map(content.files.map((file) => [file.path, file.data]));
      for (const [index, component] of content.components.prompts.entries()) {
        const id = localOrigin ? `local:${localOrigin.id}:${component.name}` : `agent-plugin:${packageName}:${component.name}`;
        if (localOrigin) origins.set(id, localOrigin);
        const path = content.references ? content.references.prompts[index]?.entry : `ai.agent-connector.ave/prompts/${component.name}.md`;
        const bytes = path && files.get(path);
        if (!bytes) throw new Error(`installed agent plugin prompt ${id} is missing`);
        const { fields, body } = parseFrontmatterBlock(bytes.toString("utf8"));
        if (fields.get("name") !== component.name || fields.get("kind") !== component.kind || !body.trim()
          || Buffer.byteLength(body.trim(), "utf8") > PERSONA_PROMPT_MAX_BODY_BYTES) {
          throw new Error(`installed agent plugin prompt ${id} is invalid`);
        }
        if (component.kind === "persona") {
          if (next.has(id)) throw new Error(`duplicate installed agent plugin persona ${id}`);
          next.set(id, {
            id,
            name: `${component.name} (${localOrigin?.label ?? packageName})`,
            ...(localOrigin ? { localOrigin } : {}),
            description: fields.get("description") ?? "",
            systemPromptAdd: body.trim(),
            filePath: localOrigin ? `local://${localOrigin.id}/${component.name}.md` : `agent-plugin://${packageName}/${component.name}.md`,
            origin: { kind: "agent-plugin", package: packageName, version },
          });
        } else {
          if (nextTemplates.has(id)) throw new Error(`duplicate installed agent plugin template ${id}`);
          nextTemplates.set(id, {
            id, packageName: localOrigin?.id ?? packageName, version, name: component.name,
            description: fields.get("description") ?? "",
            ...(fields.get("argumentHint") ? { argumentHint: fields.get("argumentHint") } : {}),
            body: body.trim(),
          });
        }
      }
    }
    for (const { origin, version, contributions } of extensions) {
      const { personas, templates } = this.projectExtensionPrompts({
        pluginId: origin.id, pluginVersion: version, contributions,
      }, origin);
      for (const [id, prompt] of personas) {
        if (next.has(id) || nextTemplates.has(id)) throw new Error(`Duplicate local extension prompt: ${id}`);
        next.set(id, prompt);
      }
      for (const [id, prompt] of templates) {
        if (next.has(id) || nextTemplates.has(id)) throw new Error(`Duplicate local extension prompt: ${id}`);
        nextTemplates.set(id, prompt);
        origins.set(id, origin);
      }
    }
    const localTemplates = new Map([...nextTemplates].flatMap(([id, prompt]) => {
      const origin = origins.get(id);
      return origin ? [[id, { prompt, origin }] as const] : [];
    }));
    return () => {
      if (local) {
        this.localPersonas = next;
        this.localTemplates = localTemplates;
        return;
      }
      this.agentPluginPersonas = next;
      this.agentPluginTemplates = nextTemplates;
    };
  }

  // Prepare prompt replacement for one receipt-covered extension generation.
  preparePluginGeneration(generation: ActivePluginGeneration): { publish(): void } {
    // Only this plugin's prompts: ids are plugin-scoped, and publish applies them to the live maps so a plugin published in between is kept.
    const { personas, templates } = this.projectExtensionPrompts(generation);
    return { publish: () => this.replacePluginPrompts(generation.pluginId, personas, templates) };
  }

  private projectExtensionPrompts(
    generation: Pick<ActivePluginGeneration, "pluginId" | "pluginVersion" | "contributions">,
    localOrigin?: LocalContentOrigin,
  ) {
    const personas = new Map<string, PersonaPrompt>();
    const templates = new Map<string, AgentPluginTemplatePrompt>();
    for (const contribution of generation.contributions) {
      if (contribution.kind !== "prompt") continue;
      const file = contribution.files[0];
      if (!file || contribution.files.length !== 1) throw new Error(`extension prompt ${contribution.localId} has no single file`);
      const basename = contribution.path.split("/").at(-1)?.replace(/\.md$/u, "");
      if (!basename) throw new Error(`extension prompt ${contribution.localId} has no file name`);
      const parsed = parsePackagePrompt(Buffer.from(file.content), contribution.path, basename);
      const { fields, body } = parseFrontmatterBlock(file.content);
      const scheme = localOrigin ? "local" : "extension";
      const id = `${scheme}:${generation.pluginId}:${parsed.name}`;
      const description = new Map(fields).get("description") ?? "";
      if (personas.has(id) || templates.has(id)) throw new Error(`duplicate extension prompt ${id}`);
      if (parsed.kind === "persona") {
        personas.set(id, {
          id, name: `${parsed.name} (${localOrigin?.label ?? generation.pluginId})`, description,
          ...(localOrigin ? { localOrigin } : {}),
          systemPromptAdd: body.trim(), filePath: `${scheme}://${generation.pluginId}/${parsed.name}.md`,
          origin: { kind: "plugin", package: generation.pluginId, version: generation.pluginVersion },
        });
      } else {
        templates.set(id, {
          id, packageName: generation.pluginId, version: generation.pluginVersion, name: parsed.name,
          description, ...(new Map(fields).get("argumentHint") ? { argumentHint: new Map(fields).get("argumentHint") } : {}),
          body: body.trim(),
        });
      }
    }
    return { personas, templates };
  }

  preparePluginRemoval(pluginId: string): { publish(): void } {
    return { publish: () => this.replacePluginPrompts(pluginId, new Map(), new Map()) };
  }

  private replacePluginPrompts(
    pluginId: string,
    personas: ReadonlyMap<string, PersonaPrompt>,
    templates: ReadonlyMap<string, AgentPluginTemplatePrompt>,
  ): void {
    this.extensionPersonas = new Map([
      ...[...this.extensionPersonas].filter(([, prompt]) => prompt.origin?.package !== pluginId),
      ...personas,
    ]);
    this.extensionTemplates = new Map([
      ...[...this.extensionTemplates].filter(([, prompt]) => prompt.packageName !== pluginId),
      ...templates,
    ]);
  }

  listTemplates(workspace?: string): AgentPluginTemplatePrompt[] {
    return [...this.agentPluginTemplates.values(), ...this.extensionTemplates.values(),
      ...[...this.localTemplates.values()].filter(({ origin }) => origin.isCurrent(workspace)).map(({ prompt }) => prompt)];
  }

  async getLocalTemplate(id: string, workspace?: string): Promise<AgentPluginTemplatePrompt | null> {
    const current = this.localTemplates.get(id);
    if (!current) return null;
    await current.origin.refreshPolicy();
    return this.localTemplates.get(id) === current && current.origin.isCurrent(workspace) ? current.prompt : null;
  }

  async list(workspace?: string): Promise<PersonaPrompt[]> {
    let entries: Dirent[];
    try {
      entries = await readdir(this.userDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") entries = [];
      else throw err;
    }

    let canonicalDir: string;
    try {
      canonicalDir = await realpath(this.userDir);
    } catch {
      canonicalDir = resolve(this.userDir);
    }

    const prompts: PersonaPrompt[] = [];
    for (const entry of entries) {
      const candidate = this.promptCandidate(entry);
      if (!candidate) continue;
      const { baseId, filePath } = candidate;
      if (!LOCAL_PERSONA_PROMPT_ID.test(baseId)) {
        log.warn(`persona prompt scan: rejected non-allowlist entry: ${entry.name}`);
        continue;
      }

      let canonicalFile: string;
      try {
        canonicalFile = await realpath(join(this.userDir, filePath));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          log.warn(
            `persona prompt scan: realpath failed for ${filePath}: %s`,
            (err as Error).message,
          );
        }
        continue;
      }
      const rel = relative(canonicalDir, canonicalFile);
      if (rel.startsWith("..") || isAbsolute(rel)) {
        log.warn(
          `persona prompt scan: rejected traversal — ${filePath} -> ${canonicalFile} escapes ${canonicalDir}`,
        );
        continue;
      }

      try {
        const raw = await readFile(canonicalFile, "utf-8");
        const { fm, body } = parsePersonaPromptFrontmatter(raw);
        const id = fm.id || baseId;
        if (!LOCAL_PERSONA_PROMPT_ID.test(id) || id === "default") {
          log.warn(
            `persona prompt scan: rejected invalid frontmatter id "${id}" in ${canonicalFile}`,
          );
          continue;
        }
        const name = fm.name.trim() || id;
        const trimmedBody = body.trim();
        if (Buffer.byteLength(trimmedBody, "utf-8") > PERSONA_PROMPT_MAX_BODY_BYTES) {
          log.warn(
            `persona prompt scan: rejected oversized body for ${canonicalFile} (>${PERSONA_PROMPT_MAX_BODY_BYTES} bytes)`,
          );
          continue;
        }
        prompts.push({
          id,
          name: sanitizePersonaName(name),
          description: fm.description?.trim() ?? "",
          systemPromptAdd: trimmedBody,
          filePath: canonicalFile,
        });
      } catch (err) {
        log.warn(
          `persona prompt load failed for ${canonicalFile}: %s`,
          (err as Error).message,
        );
      }
    }

    const byId = new Map<string, PersonaPrompt>();
    for (const prompt of prompts) byId.set(prompt.id, prompt);
    return [...byId.values(), ...this.agentPluginPersonas.values(), ...this.extensionPersonas.values(),
      ...[...this.localPersonas.values()].filter((prompt) => prompt.localOrigin?.isCurrent(workspace))].sort((a, b) => a.name.localeCompare(b.name));
  }

  async get(id: string, workspace?: string): Promise<PersonaPrompt | null> {
    const trimmed = id.trim();
    if (!PERSONA_PROMPT_ID_ALLOWLIST.test(trimmed) || trimmed === "default") {
      throw new Error("invalid persona prompt id");
    }
    if (trimmed.startsWith("local:")) {
      const prompt = this.localPersonas.get(trimmed);
      await prompt?.localOrigin?.refreshPolicy();
      return this.localPersonas.get(trimmed) === prompt && prompt?.localOrigin?.isCurrent(workspace) ? prompt : null;
    }
    if (trimmed.startsWith("agent-plugin:")) return this.agentPluginPersonas.get(trimmed) ?? null;
    if (trimmed.startsWith("extension:")) return this.extensionPersonas.get(trimmed) ?? null;
    return (await this.list()).find((prompt) => prompt.id === trimmed) ?? null;
  }

  async save(input: {
    id: string;
    name: string;
    description?: string;
    systemPromptAdd: string;
  }): Promise<PersonaPrompt> {
    const id = input.id.trim();
    if (!LOCAL_PERSONA_PROMPT_ID.test(id) || id === "default") {
      throw new Error("invalid persona prompt id");
    }
    const name = sanitizePersonaName(input.name);
    const systemPromptAdd = input.systemPromptAdd.trim();
    if (!name) throw new Error("persona prompt name is required");
    if (!systemPromptAdd) throw new Error("persona prompt body is required");
    if (Buffer.byteLength(systemPromptAdd, "utf-8") > PERSONA_PROMPT_MAX_BODY_BYTES) {
      throw new Error(`persona prompt body exceeds ${PERSONA_PROMPT_MAX_BODY_BYTES} bytes`);
    }

    const filePath = join(this.userDir, `${id}.md`);
    const prompt: PersonaPrompt = {
      id,
      name,
      description: input.description?.trim() ?? "",
      systemPromptAdd,
      filePath,
    };
    await writeAuthorityFileAtomicAtPath(filePath, renderPersonaPromptFile(prompt));
    return prompt;
  }

  async delete(id: string): Promise<boolean> {
    const trimmed = id.trim();
    if (!LOCAL_PERSONA_PROMPT_ID.test(trimmed) || trimmed === "default") {
      throw new Error("invalid persona prompt id");
    }
    const prompt = (await this.list()).find((item) => item.id === trimmed);
    if (!prompt) return false;
    await bindAveHomeFiles(prompt.filePath).remove(prompt.filePath, undefined);
    return true;
  }

  private promptCandidate(entry: Dirent): { baseId: string; filePath: string } | null {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) return null;
    return {
      baseId: entry.name.replace(/\.md$/i, ""),
      filePath: entry.name,
    };
  }
}

function sanitizePersonaName(value: string): string {
  return value.replace(/[\r\n"\\<>]/g, " ").slice(0, 80).trim();
}
