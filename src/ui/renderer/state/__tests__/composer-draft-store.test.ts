import { beforeEach, describe, expect, it } from "vitest";
import { clearComposerDrafts, offerComposerText, parkComposerDraft, takeComposerDraft } from "../composer-draft-store.js";

beforeEach(clearComposerDrafts);
describe("composer draft provenance", () => {
  it("restores text and app source together after a tile unmount", () => {
    parkComposerDraft("chat", "Review this item", "app:fixture");
    expect(takeComposerDraft("chat")).toEqual({ text: "Review this item", appSource: "app:fixture" });
    expect(takeComposerDraft("chat")).toEqual({ text: "" });
  });
  it("clears the source with an empty draft and isolates conversations", () => {
    parkComposerDraft("a", "App text", "app:fixture");
    parkComposerDraft("b", "User text");
    parkComposerDraft("a", "", "app:fixture");
    expect(takeComposerDraft("a")).toEqual({ text: "" });
    expect(takeComposerDraft("b")).toEqual({ text: "User text" });
  });
  it("parks a pending app suggestion even when the current composer is empty", () => {
    const pending = [{ text: "Suggested", appSource: "app:fixture" }];
    parkComposerDraft("chat", "", undefined, pending);
    expect(takeComposerDraft("chat")).toEqual({ text: "", pendingAppDrafts: pending });
  });
  it("parks only the latest pending suggestion per conversation", () => {
    parkComposerDraft("a", "User draft", undefined, [
      { text: "Older", appSource: "app:first" },
      { text: "Latest", appSource: "app:second" },
    ]);
    parkComposerDraft("b", "Other draft", undefined, [{ text: "Other", appSource: "app:third" }]);
    expect(takeComposerDraft("a")).toEqual({ text: "User draft", pendingAppDrafts: [{ text: "Latest", appSource: "app:second" }] });
    expect(takeComposerDraft("b")).toEqual({ text: "Other draft", pendingAppDrafts: [{ text: "Other", appSource: "app:third" }] });
  });

});

describe("offerComposerText", () => {
  it("lands offered text in an empty composer", () => {
    expect(offerComposerText({ text: "" }, "Pick up where we left off.")).toEqual({ draft: { text: "Pick up where we left off." }, filled: true });
  });

  it("never replaces a draft the user left, typed or parked, nor a pending app suggestion", () => {
    parkComposerDraft("x", "half-written question", "app:fixture");
    const parked = takeComposerDraft("x");
    expect(offerComposerText(parked, "Pick up where we left off.")).toEqual({ draft: parked, filled: false });
    const typed = { text: "my own words" };
    expect(offerComposerText(typed, "Pick up where we left off.").draft).toBe(typed);
    const pending = { text: "", pendingAppDrafts: [{ text: "Suggested", appSource: "app:fixture" }] };
    expect(offerComposerText(pending, "Pick up where we left off.")).toEqual({ draft: pending, filled: false });
  });
});
