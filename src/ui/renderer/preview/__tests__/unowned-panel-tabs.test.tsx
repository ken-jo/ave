// @vitest-environment jsdom
// Panel tabs no conversation owns become the user's top-level surfaces in the default project. Before the project list has
// loaded there is no default project yet: the tabs wait for it, and none is closed.
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SavedSurface } from "../../../../shared/main-layout.js";
import { handUnownedPanelTabs, resetConversationPanelsForTest } from "../conversation-panels.js";
import { useUnownedPanelTabs } from "../unowned-panel-tabs.js";
import { getWebSurfaces, setWebSurfaceUrl } from "../web-surfaces.js";

afterEach(() => {
  cleanup();
  resetConversationPanelsForTest();
});

const terminal: SavedSurface = { kind: "terminal", tabId: "terminal:0000000a-51", ordinal: 1, cwd: "/work", url: null };
const page: SavedSurface = { kind: "browser", tabId: "browser:0000000a-52", ordinal: 2, cwd: null, url: "https://example.com/" };

describe("useUnownedPanelTabs", () => {
  it("adopts tabs handed over before the project list loaded once the default project is known, and closes none", async () => {
    const adopt = vi.fn();
    const hook = renderHook(({ projectRoot }) => useUnownedPanelTabs(projectRoot, adopt), { initialProps: { projectRoot: undefined as string | undefined } });
    setWebSurfaceUrl(page.tabId, "https://example.com/");
    handUnownedPanelTabs([terminal, page]);
    expect(adopt).not.toHaveBeenCalled();
    // While it waits, the page is in no store: its guest is kept loaded all the same.
    await act(async () => { await Promise.resolve(); });
    expect(getWebSurfaces().some((surface) => surface.tabId === page.tabId)).toBe(true);
    hook.rerender({ projectRoot: "/default" });
    expect(adopt.mock.calls).toEqual([[terminal, "/default"], [page, "/default"]]);
    // Adopted once: a later render does not adopt them again.
    hook.rerender({ projectRoot: "/default" });
    expect(adopt).toHaveBeenCalledTimes(2);
  });

  it("adopts at once when the default project is known", () => {
    const adopt = vi.fn();
    renderHook(() => useUnownedPanelTabs("/default", adopt));
    handUnownedPanelTabs([page]);
    expect(adopt.mock.calls).toEqual([[page, "/default"]]);
  });
});
