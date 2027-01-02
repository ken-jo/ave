/** Give every test file the source-tree resources the composition root supplies in the app. */
import { resolve } from "node:path";
import { beforeAll, vi } from "vitest";

const resourcePath = resolve("resources");

// Loaded in the hook, not here: a module loaded before the suite's mocks register keeps the real `node:path`.
// The actual module, because a suite may replace it with one that cannot be configured.
beforeAll(async () => {
  const resources = await vi.importActual<typeof import("../main/host-resources.js")>("../main/host-resources.js");
  if (!resources.getConfiguredHostResources()) resources.configureHostResources({ resourcePath, isPackaged: false });
});
