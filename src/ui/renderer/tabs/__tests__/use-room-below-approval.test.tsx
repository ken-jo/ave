// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TEST_IDS } from "../../../../shared/test-ids.js";
import { useRoomBelowApproval } from "../use-room-below-approval.js";

function List() {
  const { ref, room } = useRoomBelowApproval();
  return <div ref={ref} data-testid="spacer" style={{ height: room }} />;
}

afterEach(() => { vi.restoreAllMocks(); });

it("scrolls a focused control to below the card, only while the card and the list are there", async () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return this.dataset.testid === TEST_IDS.approvalLaneCard ? new DOMRect(0, 50, 300, 250) : new DOMRect(0, 40, 480, 500);
  });
  const page = (hasCard: boolean, hasList: boolean) => (
    <div data-approval-scope="">
      {hasCard ? <div data-testid={TEST_IDS.approvalLaneCard} /> : null}
      <div className="ave-settings-scroll" data-testid="page">{hasList ? <List /> : null}</div>
    </div>
  );
  const { rerender } = render(page(false, true));
  const padding = () => screen.getByTestId("page").style.scrollPaddingTop;
  expect(padding()).toBe("");
  rerender(page(true, true));
  // The card ends at 300, the page starts at 40, and 8 stay free.
  await waitFor(() => expect(padding()).toBe("268px"));
  rerender(page(false, true));
  await waitFor(() => expect(padding()).toBe(""));
  rerender(page(true, true));
  await waitFor(() => expect(padding()).toBe("268px"));
  rerender(page(true, false));
  expect(padding()).toBe("");
});
