// A turn reads its model through the conversation's route. A direct read of the chat settings would run on another model.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const TURN = join(__dirname, "../engine/turn");
const DIRECT_READ = /(?:settingsService|settings)\??\.get\(\s*["']llm["']\s*\)/g;

/** Reads that mean Settings on purpose, whatever the conversation runs on. */
const SETTINGS_READS: Record<string, number> = {
  // The chat model Settings show.
  "active-chat-model.ts": 3,
  // The model lists all routes share, and one-shot work outside a conversation.
  "provider.ts": 2,
};

it("reads the chat model settings in engine/turn only through the conversation's route", () => {
  const found = Object.fromEntries(readdirSync(TURN).filter((name) => name.endsWith(".ts")).flatMap((name) => {
    const count = readFileSync(join(TURN, name), "utf8").match(DIRECT_READ)?.length ?? 0;
    return count ? [[name, count]] : [];
  }));
  expect(found).toEqual(SETTINGS_READS);
});
