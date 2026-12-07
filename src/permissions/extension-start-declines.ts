import { join } from "node:path";
import { createLogger } from "../lib/logger.js";
import { openFeatureNamespace } from "../main/storage/feature-namespace.js";
import { readAveHomeInputSync } from "../shared/ave-home-trust.js";
import { errorMessage } from "../shared/error-message.js";
import { extensionStartIdentity, type ExtensionStartIdentity } from "./extension-start-consent.js";

const FILE_NAME = "extension-start-declines.json";
const DIGEST = /^[a-f0-9]{64}$/u;
const log = createLogger("extension-start-declines");

export interface ExtensionStartDeclineStore {
  has(start: ExtensionStartIdentity): Promise<boolean | "unavailable">;
  remember(start: ExtensionStartIdentity): Promise<void>;
}

export function createExtensionStartDeclineStore(): ExtensionStartDeclineStore {
  const namespace = openFeatureNamespace("permissions", undefined, { role: "authority" });
  let loaded: Promise<Set<string> | null> | undefined;
  let writes = Promise.resolve();
  const load = () => loaded ??= Promise.resolve().then(() => {
    const input = readAveHomeInputSync(join(namespace.dir, FILE_NAME), { requireRegularFile: true });
    if (input.status === "absent") return new Set<string>();
    if (input.status !== "trusted") throw new Error("Extension start declines are unverified");
    const value: unknown = JSON.parse(input.bytes.toString("utf8"));
    if (!Array.isArray(value) || !value.every((digest) => typeof digest === "string" && DIGEST.test(digest))) {
      throw new Error("Extension start declines are invalid");
    }
    return new Set<string>(value);
  }).catch((error: unknown) => {
    log.warn("Extension start decline read failed: %s", errorMessage(error));
    return null;
  });
  const keyOf = ({ key, identity }: ExtensionStartIdentity) => extensionStartIdentity({ key, identity });
  return {
    async has(start) {
      return (await load())?.has(keyOf(start)) ?? "unavailable";
    },
    remember(start) {
      const key = keyOf(start);
      writes = writes.then(async () => {
        const declines = await load();
        if (declines === null || declines.has(key)) return;
        const next = [...declines, key];
        await namespace.writeJson(FILE_NAME, next);
        declines.add(key);
      }).catch((error: unknown) => {
        log.warn("Extension start decline write failed: %s", errorMessage(error));
      });
      return writes;
    },
  };
}
