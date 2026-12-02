import { resolve } from "node:path";
import { beforeAll } from "vitest";
import { configureHostResources } from "../../main/host-resources.js";

/** Register the source-tree resources used by native helpers in this test suite. */
export function withSourceHostResources(): void {
  beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));
}
