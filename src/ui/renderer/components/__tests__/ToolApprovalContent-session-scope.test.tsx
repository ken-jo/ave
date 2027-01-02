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

  it.each([
    ["en", /read requests.*scripts.*click, submit forms and do other things on the page.*anywhere on the network.*stores in the browser except sign-in cookies marked as protected/i],
    ["ko", /읽기 요청.*스크립트.*클릭이나 양식 제출 같은 페이지 동작.*어디로든 정보를 보낼.*로그인 쿠키를 뺀.*저장 정보/],
  ] as const)("discloses network, storage and page actions on the %s site card", async (locale, disclosure) => {
    const prev = getLocale();
    try {
      await loadLocaleMessages(locale);
      setLocale(locale);
      renderApproval(REQUEST, vi.fn());
      expect(screen.getByTestId("browser-site-approval-this-consequence").textContent).toMatch(disclosure);
    } finally {
      setLocale(prev);
    }
  });

  // The tool's own description is read by the model, not by the person: it keeps the technical names.
  it.each([
    ["en", /JavaScript.*network.*non-HttpOnly.*click, submit forms and trigger other page actions/i],
    ["ko", /JavaScript.*네트워크.*HttpOnly.*클릭.*양식 제출.*페이지 동작/],
  ] as const)("discloses network, storage and page actions in the %s tool description", async (locale, disclosure) => {
    const prev = getLocale();
    try {
      await loadLocaleMessages(locale);
      setLocale(locale);
      expect(t("be_browserTools.evalDescription")).toMatch(disclosure);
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
