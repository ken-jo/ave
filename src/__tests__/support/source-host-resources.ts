import { resolve } from "node:path";
import { beforeAll } from "vitest";
import { configureHostResources } from "../../main/host-resources.js";

/** Register the source-tree resources used by native helpers. */
export function registerSourceHostResources(): void {
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
}

export function withSourceHostResources(): void {
  beforeAll(registerSourceHostResources);
}
