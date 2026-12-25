// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import { getLocale, setLocale } from "../../../../i18n/runtime.js";
import type { ApprovalRequest } from "../../types.js";
import { renderApproval } from "./support/render-approval.js";

const originalLocale = getLocale();
afterEach(() => {
  setLocale(originalLocale);
  vi.unstubAllGlobals();
});

const FILE = Buffer.from(Array.from({ length: 120_000 }, (_, index) => (index * 167 + (index >> 8)) % 256)).toString("base64");

function showCard(args: Record<string, unknown>, source: "mcp" | "plugin" = "plugin"): string {
  const request: ApprovalRequest = {
    id: "file-data", category: "tool", kind: "tool", allowedChoices: ["allow-once", "deny-once"], toolName: "upload_file", toolCategory: "meta",
    args, reason: "review", source, sourcePluginId: "meeting", createdAt: 0, requireExplicit: true, trustOrigin: "user-keyboard",
  };
  renderApproval(request, vi.fn());
  return screen.getByTestId("approval-action-primary").textContent ?? "";
}

describe("file data on an approval card", () => {
  it.each([["en", "data"], ["ko", "데이터"]] as const)("names a nested file by size, type and name in %s", (locale, word) => {
    setLocale(locale);
    const args = { sessionId: "s1", files: [{ name: "meeting.wav", mimeType: "audio/wav", bytesBase64: FILE }] };
    const before = structuredClone(args);
    expect(JSON.parse(showCard(args))).toEqual({
      sessionId: "s1", files: [{ name: "meeting.wav", mimeType: "audio/wav", bytesBase64: `${word}, 117.2 KB, audio/wav, meeting.wav` }],
    });
    expect(args).toEqual(before);
  });

  it("names a data URL and a value without a name the same way for an MCP server", () => {
    setLocale("en");
    expect(JSON.parse(showCard({ image: `data:image/png;base64,${FILE}`, blob: FILE }, "mcp"))).toEqual({
      image: "data, 117.2 KB, image/png", blob: "data, 117.2 KB",
    });
  });

  it("shortens a very long file name", () => {
    setLocale("en");
    const shown = JSON.parse(showCard({ filename: `${"n".repeat(300)}.wav`, data: FILE })) as { data: string };
    expect(shown.data).toBe(`data, 117.2 KB, ${"n".repeat(79)}…`);
  });

  it("shows arguments without file data exactly as they are", () => {
    const args = { text: "Delete the old report. ".repeat(200), digest: "9f86d081884c7d65".repeat(200), nested: { list: [1, null, "x"] } };
    expect(showCard(args)).toBe(JSON.stringify(args, null, 2));
  });

  it("keeps the encoded text in the full input", () => {
    showCard({ data: FILE });
    expect(screen.getByTestId("tool-approval-panel").textContent).toContain(FILE);
  });
});
