import { type BaseWindow, session, type WebContents } from "electron";
import type { Server } from "node:http";
import type { createBrowserPageActions } from "../../../src/main/browser/browser-actions.js";
import { browserTabRegistry } from "../../../src/main/browser/browser-tab-registry.js";
import type { BrowserSessionActor } from "../../../src/shared/browser-surface.js";

type PageActions = ReturnType<typeof createBrowserPageActions>;

export async function listenOnLoopback(server: Server, failure: string): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error(failure);
  return `http://127.0.0.1:${address.port}`;
}

// Promotes the fixture tab, then prepares and navigates it under a bootstrap lease.
export async function navigateUnderBootstrapLease(actions: PageActions, record: () => Parameters<PageActions["prepare"]>[0]["tab"],
  { windowId, rendererTabId, tabId, actor, url, origin }: Record<"rendererTabId" | "tabId" | "url" | "origin", string> & { windowId: number; actor: BrowserSessionActor }) {
  browserTabRegistry.setActiveSurface(windowId, { kind: "browser", tabId: rendererTabId });
  await actions.prepare({ tab: record(), signal: new AbortController().signal });
  const lease = browserTabRegistry.acquireControl(record(), actor);
  try { await actions.navigate({ tab: record(), signal: record().actions.signal, leaseId: lease.id }, url, origin); }
  finally { browserTabRegistry.releaseControl(tabId, lease.id); }
}

export async function clearNativeBrowserStorage(partitionName: string): Promise<void> {
  await Promise.all([session.defaultSession, session.fromPartition(partitionName)].map(async (partition) => {
    await partition.clearStorageData();
    await partition.clearCache();
  }));
}

export function assertNativeBrowserState(window: BaseWindow, guest: WebContents, rendererTabId: string): void {
  if (browserTabRegistry.controlState(window.id).tabs.length !== 1) {
    throw new Error("Browser fixture tab registry is dirty");
  }
  const tab = browserTabRegistry.liveRendererTab(window.id, rendererTabId);
  if (!tab?.guest || tab.guest !== guest || guest.isDestroyed()) {
    throw new Error("Browser fixture guest binding is dirty");
  }
  if (guest.getZoomFactor() !== 1) throw new Error("Browser fixture zoom is dirty");
}
