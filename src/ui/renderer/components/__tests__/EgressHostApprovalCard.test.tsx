// @vitest-environment jsdom
import "../../../../../test/renderer/setup.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { getLocale, setLocale } from "../../../../i18n/runtime.js";
import { EgressHostApprovalCard } from "../permissions/EgressHostApprovalCard.js";
import { TEST_IDS } from "../../../../shared/test-ids.js";
import { ApprovalSurfaceProvider, type ApprovalSurfaceContextValue } from "../../hooks/use-approval.js";
import { selectDecision } from "./support/decision-bar.js";

let previousLocale: ReturnType<typeof getLocale>;
beforeEach(() => { previousLocale = getLocale(); });
afterEach(() => { setLocale(previousLocale); cleanup(); });

describe("EgressHostApprovalCard while boot refuses the home folder", () => {
  it("answers a lasting grant once and shows a localized notice", () => {
    setLocale("en");
    const onDecide = vi.fn();
    const notice = vi.fn();
    render(
      <ApprovalSurfaceProvider value={{ notice } as unknown as ApprovalSurfaceContextValue}>
        <EgressHostApprovalCard request={{ id: "ask-refused", category: "tool", kind: "egress-host", toolName: "bash",
          args: { host: "example.com", port: 443 }, reason: "The command requests a network connection.",
          requireExplicit: true, createdAt: 0, nonce: "nonce", hmac: "signature", allowedChoices: ["allow-once", "deny-once"],
          egressHost: { host: "example.com", port: 443, rule: null, network: "public", scopes: ["once", "always"] },
          homeFolderRefused: true }} conversationLabel="Build fixes" onDecide={onDecide} />
      </ApprovalSurfaceProvider>,
    );
    selectDecision("allow-everywhere");
    fireEvent.click(screen.getByTestId(TEST_IDS.allowSessionButton));
    expect(onDecide).toHaveBeenCalledWith("allow-once", undefined, { egressScope: "once" });
    expect(notice).toHaveBeenCalledWith(expect.stringContaining("Allowed once only"));
  });
});
