import { agentPluginContributionTrustFile, pluginMcpContributionTrustFile, PluginContributionTrustStore } from "../plugins/plugin-contribution-trust.js";
import { resolvePluginPaths } from "../plugins/plugin-paths.js";
import { mcpTrustValue } from "./stdio-access.js";
import { aveHome } from "../shared/ave-home.js";
import { readAveHomeInput } from "../shared/ave-home-trust.js";
import { McpGovernance } from "./mcp-governance.js";
import { normalizedServers } from "./server-config.js";
import { userServerFingerprint, userServerTrustSecretId } from "./user-server-trust.js";
import { mcpSelectedCredentialKey, mcpSelectionPath, parseMcpSelection, selectedMcpPackageMatchesLaunch, usesWindowsMcpSelection } from "./windows-mcp-selection.js";

/** The access receipts saved for servers that packages and local extensions contribute. */
export function contributedMcpAccess(): string[] {
  return [pluginMcpContributionTrustFile(resolvePluginPaths().cacheRoot),
    agentPluginContributionTrustFile("mcpServer"), agentPluginContributionTrustFile("mcpServer", true)]
    .flatMap(file => new PluginContributionTrustStore("mcpServer", file).mcpAccessReceipts());
}

/** Boot reads demand only. Migration, secret updates and server registration belong to the manager. */
export async function hasMcpHolderDemand(readSecret: (key: string) => Promise<string | null>, path = mcpSelectionPath(aveHome())): Promise<boolean> {
  // A stored contribution scope requests backend detection only; projection admission still checks the current generation.
  if (contributedMcpAccess().length > 0) return true;
  const input = await readAveHomeInput(path);
  if (input.status !== "trusted") return false;
  const document = JSON.parse(input.bytes.toString("utf8"));
  const servers = normalizedServers(document).filter(server => server.sandboxEnabled === true);
  if (!servers.length) return false;
  const policy = new McpGovernance();
  const selection = usesWindowsMcpSelection(path) ? parseMcpSelection(document) : undefined;
  for (const server of servers) {
    if (!policy.validateUserConfig(server).valid || selection && !selectedMcpPackageMatchesLaunch(selection, server)) continue;
    const key = userServerTrustSecretId(server.id);
    const revision = selection?.credentials[key];
    if (selection && !revision) continue;
    if (mcpTrustValue(await readSecret(revision ? mcpSelectedCredentialKey(key, revision) : key)) === userServerFingerprint(server)) return true;
  }
  return false;
}
