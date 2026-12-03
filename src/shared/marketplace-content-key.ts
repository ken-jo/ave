import { isPackageName } from "../marketplace/catalog/types.js";
import { isMarketplaceProviderPresetId } from "./marketplace-package-assets.js";

export const CONTENT_INSTALL_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

export function isSettingsContentKey(key: unknown): key is string {
  return typeof key === "string" && (key.startsWith("provider:")
    ? isMarketplaceProviderPresetId(key.slice("provider:".length))
    : key.startsWith("messaging-connection:") && isPackageName(key.slice("messaging-connection:".length)));
}
