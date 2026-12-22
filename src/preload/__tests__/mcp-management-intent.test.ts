import { afterEach, describe, expect, it, vi } from "vitest";
import { ipcRenderer } from "electron";
import { mcpApiSurface } from "../mcp-api-surface.js";
import { CHANNELS } from "../../contract/app-contract.js";

vi.mock("electron", () => ({ ipcRenderer: { invoke: vi.fn(async () => undefined) } }));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe("MCP management preload intent", () => {
  it("sends separate native intents for opening and confirming the Off review", async () => {
    vi.stubGlobal("navigator", { userActivation: { isActive: true } });
    await mcpApiSurface.getManagementState("notes");
    const intent = { inputOrigin: "user-keyboard", userActivation: true };
    expect(ipcRenderer.invoke).toHaveBeenCalledWith(CHANNELS.mcp.managementState, "notes", intent);
    const change = { mode: "off" as const, image: "b".repeat(64), reviewId: "review" };
    await mcpApiSurface.startServer("notes", "a".repeat(64), change);
    expect(ipcRenderer.invoke).toHaveBeenCalledWith(CHANNELS.mcp.startServer, "notes", "a".repeat(64), intent, change);
  });
  it("sends the reviewed scope and revision with the current native intent", async () => {
    vi.stubGlobal("navigator", { userActivation: { isActive: true } });
    const change = { mode: "on" as const, accessRevision: "b".repeat(64),
      access: { sites: ["registry.example.test"], deniedSites: [], folders: ["/fixtures/data"] } };
    await mcpApiSurface.startServer("notes", "a".repeat(64), change);
    expect(ipcRenderer.invoke).toHaveBeenCalledWith(CHANNELS.mcp.startServer, "notes", "a".repeat(64),
      { inputOrigin: "user-keyboard", userActivation: true }, change);
  });
  it.each([true, false])("derives current activation (%s) for start, undo and credential clear in isolated preload", async (isActive) => {
    vi.stubGlobal("navigator", { userActivation: { isActive } });
    await mcpApiSurface.startServer("local-notes", "a".repeat(64));
    expect(ipcRenderer.invoke).toHaveBeenNthCalledWith(1, CHANNELS.mcp.startServer, "local-notes", "a".repeat(64),
      { inputOrigin: "user-keyboard", userActivation: isActive });
    await mcpApiSurface.undoRemove("local-notes");
    expect(ipcRenderer.invoke).toHaveBeenNthCalledWith(2, CHANNELS.mcp.undoRemove, "local-notes",
      { inputOrigin: "user-keyboard", userActivation: isActive });
    await mcpApiSurface.clearApiKey("local-notes");
    expect(ipcRenderer.invoke).toHaveBeenNthCalledWith(3, CHANNELS.mcp.clearApiKey, "local-notes",
      { inputOrigin: "user-keyboard", userActivation: isActive });
  });
});
