// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import { renderApproval } from "./support/render-approval.js";
import type { ApprovalRequest } from "../../types.js";
import { getLocale, loadLocaleMessages, setLocale, t } from "../../../../i18n/index.js";

const REQUEST: ApprovalRequest = {
  id: "site", category: "tool", toolName: "browser_navigate", source: "builtin", toolCategory: "network",
  sessionId: "conversation", args: { url: "https://a.example/path" }, reason: "Open a site", createdAt: 1,
  browserSite: "https://a.example:443", requireExplicit: true, exactRecordAllowed: false, persistentAllowAllowed: false,
  allowedChoices: ["allow-once", "deny-once"],
};

describe("ToolApprovalContent site scope", () => {
  it.each([["siteAllow", "this-site"], ["siteAllowAny", "any-site"]] as const)("sends %s as a site choice without recording a tool grant", (label, choice) => {
    const decide = vi.fn();
    renderApproval(REQUEST, decide);
    expect(screen.getByRole("dialog", { name: t("toolApprovalDialog.siteTitle", { origin: "https://a.example" }) })).toBeInTheDocument();
    expect(screen.queryByRole("heading")).toBeNull();
    expect(decide).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: t(`toolApprovalDialog.${label}`) }));
    expect(decide).toHaveBeenCalledExactlyOnceWith("allow-once", undefined, { browserSiteChoice: choice });
    expect(screen.queryByTestId("approval-decision-bar")).toBeNull();
  });
  it("says in plain words what is asked, shows the origin, and states what allowing any site means", () => {
    renderApproval(REQUEST, vi.fn());
    const card = screen.getByTestId("browser-site-approval-card");
    expect(card.textContent).toContain(t("toolApprovalDialog.siteRequest"));
    expect(screen.getByTestId("browser-site-approval-origin").textContent).toBe("https://a.example");
    expect(screen.getByTestId("browser-site-approval-this-consequence").textContent).toBe(
      t("toolApprovalDialog.siteAllowThisConsequence"),
    );
    expect(screen.getByTestId("browser-site-approval-any-consequence").textContent).toBe(t("toolApprovalDialog.siteAllowAnyConsequence"));
    // The tool's internal name is not what the user is deciding about.
    expect(card.textContent).not.toContain("browser_navigate");
    // The choices and their order are unchanged.
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([t("toolApprovalDialog.siteAllow"), t("toolApprovalDialog.siteAllowAny"), t("toolApprovalDialog.decisionDeny")]);
  });

  it("discloses page JavaScript network and non-HttpOnly storage reach in EN and KO", async () => {
    const prev = getLocale();
    try {
      await loadLocaleMessages("en");
      setLocale("en");
      expect(t("toolApprovalDialog.siteAllowScope", { site: "a.example" })).toMatch(/JavaScript.*network.*non-HttpOnly/i);
      const first = renderApproval(REQUEST, vi.fn());
      const enDisclosure = screen.getByTestId("browser-site-approval-this-consequence").textContent ?? "";
      expect(enDisclosure).toMatch(/JavaScript/i);
      expect(enDisclosure).toMatch(/network/i);
      expect(enDisclosure).toMatch(/non-HttpOnly/i);
      expect(t("be_browserTools.evalDescription")).toMatch(/network/i);
      expect(t("be_browserTools.evalDescription")).toMatch(/non-HttpOnly/i);
      first.unmount();

      await loadLocaleMessages("ko");
      setLocale("ko");
      expect(t("toolApprovalDialog.siteAllowScope", { site: "a.example" })).toMatch(/JavaScript.*네트워크.*HttpOnly/);
      renderApproval(REQUEST, vi.fn());
      const koDisclosure = screen.getByTestId("browser-site-approval-this-consequence").textContent ?? "";
      expect(koDisclosure).toMatch(/JavaScript/i);
      expect(koDisclosure).toContain("네트워크");
      expect(koDisclosure).toMatch(/HttpOnly/);
      expect(t("be_browserTools.evalDescription")).toContain("네트워크");
      expect(t("be_browserTools.evalDescription")).toMatch(/HttpOnly/);
    } finally {
      setLocale(prev);
    }
  });
  it("denies dismissal by default", () => {
    const decide = vi.fn();
    renderApproval(REQUEST, decide);
    fireEvent.keyDown(screen.getByTestId("browser-site-approval-card"), { key: "Escape" });
    expect(decide).toHaveBeenCalledExactlyOnceWith("deny-once", undefined, undefined);
  });
});
