// The project home's continue-chat start reopens a chat, then offers a draft to its composer once a tile holds it. The offer is
// for that one reopening: it never waits for a later, unrelated visit to the chat.
import type { TileSession } from "../chat-group-session-registry.js";

type Tile = Pick<TileSession, "chatGroupId" | "sessionId">;

/** Text waiting for the tile that will hold `sessionId`, with the tiles as they were when the chat was reopened. */
export interface PendingComposerOffer {
  sessionId: string;
  text: string;
  tiles: string;
}

/** Which conversation each tile holds, as one comparable value. */
function tileSignature(tiles: readonly Tile[]): string {
  return tiles.map((tile) => `${tile.chatGroupId}=${tile.sessionId}`).sort().join("\u0000");
}

export function pendingComposerOffer(sessionId: string, text: string, tiles: readonly Tile[]): PendingComposerOffer {
  return { sessionId, text, tiles: tileSignature(tiles) };
}

/**
 * What to do with a pending offer as the tiles stand now: offer it to the tile holding the chat; wait while the tiles are as they
 * were or a tile is still being given its conversation (an empty session); otherwise drop it. The tiles changed without the chat
 * in any of them, so the reopening did not land (the user opened another conversation first, or the load went elsewhere).
 */
export function settleComposerOffer(offer: PendingComposerOffer, tiles: readonly Tile[]): { kind: "offer"; chatGroupId: string } | { kind: "wait" } | { kind: "drop" } {
  const holder = tiles.find((tile) => tile.sessionId === offer.sessionId);
  if (holder) return { kind: "offer", chatGroupId: holder.chatGroupId };
  if (tileSignature(tiles) === offer.tiles || tiles.some((tile) => tile.sessionId === "")) return { kind: "wait" };
  return { kind: "drop" };
}
