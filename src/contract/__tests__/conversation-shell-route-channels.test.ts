import { expect, it } from "vitest";
import { CHANNEL_GESTURE, isPublicChannel } from "../app-contract.js";
import { PERMISSIONS } from "../../shared/ipc-channels.js";

it("keeps conversation route reads, writes and updates on the internal surface", () => {
  expect(isPublicChannel(PERMISSIONS.getConversationShellRoute)).toBe(false);
  expect(isPublicChannel(PERMISSIONS.setConversationShellRoute)).toBe(false);
  expect(isPublicChannel(PERMISSIONS.conversationShellRouteChanged)).toBe(false);
  expect(CHANNEL_GESTURE[PERMISSIONS.setConversationShellRoute]).toBe("required");
});
