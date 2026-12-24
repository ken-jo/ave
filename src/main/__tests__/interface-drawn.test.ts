// @vitest-environment jsdom
import { runInNewContext } from "node:vm";
import type { WebContents } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { info } = vi.hoisted(() => ({ info: vi.fn() }));
vi.mock("../../lib/logger.js", () => ({ createLogger: () => ({ info }) }));

import { logInterfaceDrawn } from "../interface-drawn.js";

const page = {
  executeJavaScript: async (script: string) => { await runInNewContext(script, { document, MutationObserver }); },
} as unknown as WebContents;
const root = () => {
  const element = document.getElementById("root");
  if (!element) throw new Error("The fixture page has no root");
  return element;
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("main interface drawn record", () => {
  beforeEach(() => {
    info.mockClear();
    document.body.innerHTML = '<div id="root"><div data-ave-boot-splash>Ave</div></div>';
  });
  afterEach(() => { document.body.innerHTML = ""; });

  it.each([
    ["the boot splash stays", () => {}],
    ["React commits an empty root", () => root().replaceChildren()],
    ["the boot-failure panel replaces it", () => { root().innerHTML = '<div role="alert">Reload</div>'; }],
  ])("stays unwritten while %s", async (_name, change) => {
    void logInterfaceDrawn(page, "bootstrap-complete");
    change();
    await settle();
    expect(info).not.toHaveBeenCalled();
  });

  it("is written once when the app shell is committed", async () => {
    const written = logInterfaceDrawn(page, "bootstrap-complete");
    root().innerHTML = '<div><div data-testid="app-shell"></div></div>';
    await written;
    expect(info).toHaveBeenCalledExactlyOnceWith({ reason: "bootstrap-complete" }, "main interface drawn");
  });

  it("is written for a shell committed before the page was asked", async () => {
    root().innerHTML = '<div data-testid="app-shell"></div>';
    await logInterfaceDrawn(page, "bootstrap-complete");
    expect(info).toHaveBeenCalledOnce();
  });

  it("stays unwritten when the window goes away first", async () => {
    await logInterfaceDrawn({ executeJavaScript: () => Promise.reject(new Error("destroyed")) } as unknown as WebContents, "test");
    expect(info).not.toHaveBeenCalled();
  });
});
