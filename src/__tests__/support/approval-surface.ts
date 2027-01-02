import type { WebContents } from "electron";
import { afterEach } from "vitest";
import * as approvalSurfaces from "../../main/approval-surfaces.js";
import type { SurfaceRef } from "../../permissions/approval-surface-registry.js";

// Counts down without end, so it starts below every number that a fixture picks for itself.
let nextId = -1_000_000;
const fixtures = new Map<object, ReturnType<typeof approvalSurfaces.attachApprovalSurface>>();

/** Give a renderer fixture the same host registration as a real window. */
export function testSurface(contents: object, host = approvalSurfaces): SurfaceRef {
  const target = contents as WebContents;
  const existing = fixtures.get(contents)?.surface ?? host.surfaceForContents(target);
  if (existing) return existing;
  const attachment = host.attachApprovalSurface(target, --nextId);
  fixtures.set(contents, attachment);
  return attachment.surface;
}

afterEach(() => {
  for (const attachment of fixtures.values()) attachment.detach();
  fixtures.clear();
});
