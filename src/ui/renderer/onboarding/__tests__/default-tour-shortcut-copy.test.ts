// The tour shows each step's key as a platform badge (keyHint), so its copy must not spell a Mac-only key that Windows and Linux users don't have.
import { describe, expect, it } from "vitest";
import { en } from "../../../../i18n/messages/en.js";
import { ko } from "../../../../i18n/messages/ko.js";

const MAC_ONLY_KEY = /[⌘⌥⌃]/u;

describe("default tour copy", () => {
  it.each([["en", en], ["ko", ko]] as const)("names no Mac-only modifier in %s", (_locale, catalog) => {
    const offending = Object.entries(catalog)
      .filter(([key, value]) => key.startsWith("defaultTourScenarios.") && MAC_ONLY_KEY.test(value))
      .map(([key]) => key);
    expect(offending).toEqual([]);
  });
});
