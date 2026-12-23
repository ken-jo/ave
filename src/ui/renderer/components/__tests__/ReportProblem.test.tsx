// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installMockAveApi } from "../../../../../test/renderer/mock-ave-api.js";
import { ko } from "../../../../i18n/messages/ko.js";
import { settleAssistantRound } from "../../../../lib/chat-stream-state.js";
import type { TurnFailureCategory } from "../../../../shared/turn-failure-categories.js";
import { AssistantCard } from "../AssistantCard.js";
import { ErrorBoundary } from "../ErrorBoundary.js";
import { ENTRY_SUBJECT } from "../../tabs/git-marketplace/labels.js";
import { MarketplaceProblem } from "../../tabs/git-marketplace/MarketplaceProblem.js";

let writeText: ReturnType<typeof vi.fn>;
let api: ReturnType<typeof installMockAveApi>;
beforeEach(() => {
  api = installMockAveApi();
  writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});

const SECRET = "/Users/somebody/letter.md sk-secret person@example.test build.internal.example.test";

function Broken(): never {
  throw new TypeError(`Cannot read properties of undefined (reading '${SECRET}')`);
}

function failedReply(failureCategory: TurnFailureCategory) {
  const [entry] = settleAssistantRound([], "", "", { type: "error", message: SECRET, systemNotice: "stream-error", failureCategory });
  if (entry?.kind !== "assistant") throw new Error("no reply");
  return entry;
}

async function openReport(): Promise<HTMLTextAreaElement> {
  fireEvent.click(screen.getByTestId("error-report-button"));
  const field = await screen.findByTestId("error-report-text") as HTMLTextAreaElement;
  await waitFor(() => expect(field.value).toContain(ko["errorReport.whatHappened"]));
  return field;
}
const openedAddress = () => String(vi.mocked(api.openExternalUrl).mock.calls[0]?.[0]);

describe("reporting a problem", () => {
  it("opens the public form with the edited text and none of the provider's words", async () => {
    render(<AssistantCard entry={failedReply("provider")} />);
    const field = await openReport();
    expect(field.value).toContain("[provider]");
    expect(field.value).not.toMatch(/somebody|sk-secret|example\.test/u);
    expect(screen.getByText(ko["errorReport.publicNotice"])).toBeTruthy();
    expect(api.openExternalUrl).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: `${field.value}\nIt stopped.` } });
    fireEvent.click(screen.getByTestId("error-report-open"));
    await waitFor(() => expect(api.openExternalUrl).toHaveBeenCalledTimes(1));
    expect(new URL(openedAddress()).searchParams.get("report")).toContain("It stopped.");
    expect(openedAddress()).not.toMatch(/somebody|sk-secret|example\.test/u);
    expect(writeText).not.toHaveBeenCalled();
  });

  it.each(["auth", "rate-limit", "context", "network", "model", "refusal"] as const)("offers no report for a %s failure", (category) => {
    render(<AssistantCard entry={failedReply(category)} />);
    expect(screen.queryByTestId("error-report-button")).toBeNull();
  });

  it("copies a text that is too long and says to paste it", async () => {
    render(<AssistantCard entry={failedReply("internal")} />);
    const long = "a".repeat(7_000);
    fireEvent.change(await openReport(), { target: { value: long } });
    expect(screen.getByTestId("error-report-too-long")).toBeTruthy();
    fireEvent.click(screen.getByTestId("error-report-open"));
    await screen.findByText(ko["errorReport.outcome.pasting"]);
    expect(writeText).toHaveBeenCalledWith(long);
    expect(new URL(openedAddress()).searchParams.has("report")).toBe(false);
  });

  it("does not open an empty form when the long text could not be copied", async () => {
    writeText.mockRejectedValue(new Error("denied"));
    render(<AssistantCard entry={failedReply("internal")} />);
    fireEvent.change(await openReport(), { target: { value: "a".repeat(7_000) } });
    fireEvent.click(screen.getByTestId("error-report-open"));
    expect((await screen.findByRole("alert")).textContent).toBe(ko["errorReport.outcome.copy-failed"]);
    expect(api.openExternalUrl).not.toHaveBeenCalled();
  });

  it("works from the fallback of a view that could not be shown", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    render(<ErrorBoundary><Broken /></ErrorBoundary>);
    const field = await openReport();
    expect(field.value).toContain("TypeError: Cannot read a property of undefined");
    expect(field.value).not.toMatch(/somebody|sk-secret|example\.test/u);
    quiet.mockRestore();
  });

  it("offers a report for a damaged extension store and not for a wrong address", async () => {
    const problem = (code: "SOURCE_LIST_UNREADABLE" | "SOURCE_UNREACHABLE") =>
      <MarketplaceProblem failure={{ code, message: SECRET }} subject={ENTRY_SUBJECT} />;
    const { rerender } = render(problem("SOURCE_UNREACHABLE"));
    expect(screen.queryByTestId("error-report-button")).toBeNull();
    rerender(problem("SOURCE_LIST_UNREADABLE"));
    const field = await openReport();
    expect(field.value).toContain("[SOURCE_LIST_UNREADABLE]");
    expect(field.value).not.toMatch(/somebody|sk-secret|example\.test/u);
  });
});
