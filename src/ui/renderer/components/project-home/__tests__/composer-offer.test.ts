import { describe, expect, it } from "vitest";
import { pendingComposerOffer, settleComposerOffer } from "../composer-offer.js";

const BEFORE = [{ chatGroupId: "g1", sessionId: "new-chat" }];

describe("settleComposerOffer", () => {
  it("offers to the tile that holds the reopened chat", () => {
    const offer = pendingComposerOffer("x", "이어서", BEFORE);
    expect(settleComposerOffer(offer, [{ chatGroupId: "g1", sessionId: "x" }])).toEqual({ kind: "offer", chatGroupId: "g1" });
  });

  it("waits while the tiles are as they were, or while a tile is still being given its conversation", () => {
    const offer = pendingComposerOffer("x", "이어서", BEFORE);
    expect(settleComposerOffer(offer, [...BEFORE])).toEqual({ kind: "wait" });
    expect(settleComposerOffer(offer, [...BEFORE, { chatGroupId: "g2", sessionId: "" }])).toEqual({ kind: "wait" });
  });

  it("drops the offer once the tiles change without the chat, so a later visit to it gets nothing", () => {
    const offer = pendingComposerOffer("x", "이어서", BEFORE);
    // The user opened another conversation first.
    const other = [{ chatGroupId: "g1", sessionId: "y" }];
    expect(settleComposerOffer(offer, other)).toEqual({ kind: "drop" });
    // Order of the tiles alone is not a change.
    const two = [{ chatGroupId: "g1", sessionId: "a" }, { chatGroupId: "g2", sessionId: "b" }];
    expect(settleComposerOffer(pendingComposerOffer("x", "이어서", two), [...two].reverse())).toEqual({ kind: "wait" });
  });
});
