import { isPackageName } from "../marketplace/catalog/types.js";
import { isPortablePluginName } from "./portable-plugin-name.js";
import { isMarketplaceProviderPresetId } from "./marketplace-package-assets.js";

export const CONTENT_INSTALL_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

export function isSettingsContentKey(key: unknown): key is string {
  return typeof key === "string" && (key.startsWith("provider:")
    ? isMarketplaceProviderPresetId(key.slice("provider:".length))
    : key.startsWith("messaging-connection:") && isPackageName(key.slice("messaging-connection:".length)));
}

export function isMarketplaceContentKey(key: unknown): key is string {
  if (isSettingsContentKey(key)) return true;
  if (typeof key !== "string") return false;
  const colon = key.indexOf(":");
  const kind = key.slice(0, colon);
  const name = key.slice(colon + 1);
  return kind === "agent-plugin" ? isPortablePluginName(name)
    : (kind === "agent" || kind === "skill" || kind === "font" || kind === "language") && isPackageName(name);
}
