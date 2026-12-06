import { vi } from "vitest";
import type { SettingsService } from "../../data/settings-store.js";
import { bundledConfigId } from "../../mcp/bundled-credential.js";
import { McpGovernance } from "../../mcp/mcp-governance.js";
import { McpManager } from "../../mcp/mcp-manager.js";
import { AuthRedirectCatchers } from "../../main/auth-redirect-catcher.js";
import { ToolRegistry } from "../../tools/registry.js";
import { stageLocalAgentPlugin, type StagedContent } from "../../marketplace/content/store.js";

export const AGENT_NAME = "fixture-kit";
export const AGENT_ASSET = "skills/review/assets/notes.txt";
export const SOURCE_ID = "fixture-source";
const OAUTH_INDEX_KEY = "mcp.oauth.index";
export const OAUTH_KEY = "mcp.oauth.fixture-grant";
export const ENCRYPTION = {
  isAsyncEncryptionAvailable: async () => true,
  getSelectedStorageBackend: () => "gnome_libsecret" as const,
  encryptStringAsync: async (value: string) => Buffer.from(value),
  decryptStringAsync: async (bytes: Buffer) => ({ result: bytes.toString(), shouldReEncrypt: false }),
};

function compileAgent(version: string): ReturnType<typeof stageLocalAgentPlugin> {
  return stageLocalAgentPlugin([
    { path: "plugin.json", data: Buffer.from(JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: AGENT_NAME, version, description: "Fixture package",
    })) },
    { path: "skills/review/SKILL.md", data: Buffer.from("---\nname: review\ndescription: Review changes\n---\nReview changes.\n") },
    { path: AGENT_ASSET, data: Buffer.from("Retained fixture bytes") },
  ]);
}

const agentFixtures = new Map<string, ReturnType<typeof stageLocalAgentPlugin>>();

export function stageAgent(version = "1.0.0", commit?: string): StagedContent {
  let fixture = agentFixtures.get(version);
  if (!fixture) {
    fixture = compileAgent(version);
    agentFixtures.set(version, fixture);
  }
  const { files: cached, content, ...projection } = fixture;
  const files = cached.map((file) => ({ ...file, data: Buffer.from(file.data) }));
  const staged: StagedContent = { ...structuredClone(projection), content: { ...structuredClone({ ...content, files: [] }), files }, files };
  if (commit) {
    staged.plan = {
      ...staged.plan, minAppVersion: "0.12.0", sourceId: SOURCE_ID, sourceOrigin: "custom", snapshotCommit: commit, versionCommit: commit,
    };
  }
  return staged;
}

export function observeOAuth(secrets: SettingsService, configPath: string) {
  const deleteSecret = vi.fn((key: string) => secrets.deleteSecret(key));
  const makeManager = () => new McpManager(new McpGovernance(), new ToolRegistry(), fetch,
    configPath, undefined, undefined, undefined, {
      secrets: {
        getSecret: (key) => secrets.getSecret(key), setSecret: (key, value) => secrets.setSecret(key, value),
        canStoreEncrypted: async () => true, deleteSecret,
      },
      redirectCatchers: new AuthRedirectCatchers(), openAuthorizationUrl: async () => {},
    });
  const seed = async () => {
    const id = bundledConfigId({ kind: "agent-plugin", name: AGENT_NAME }, "fixture");
    await secrets.setSecret(OAUTH_KEY, "fixture-grant", { requireEncrypted: true });
    await secrets.setSecret(OAUTH_INDEX_KEY, JSON.stringify({ [id]: OAUTH_KEY }), { requireEncrypted: true });
  };
  return { makeManager, deleteSecret, seed };
}
