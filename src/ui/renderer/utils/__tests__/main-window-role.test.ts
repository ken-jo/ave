import { describe, expect, it } from "vitest";
import { isSecondaryMainWindow, ownsMainLayout } from "../main-window-role.js";

describe("isSecondaryMainWindow", () => {
  it("reads the role main puts on a secondary window's document", () => {
    expect(isSecondaryMainWindow("?aveWindow=secondary")).toBe(true);
    expect(isSecondaryMainWindow("")).toBe(false);
    expect(isSecondaryMainWindow("?aveWindow=primary")).toBe(false);
    expect(isSecondaryMainWindow("?other=secondary")).toBe(false);
    expect(isSecondaryMainWindow("?aveWindow=remote")).toBe(true);
  });
});

describe("ownsMainLayout", () => {
  it("is the first window and the screen of an opened computer, not a further window here", () => {
    expect(["", "?aveWindow=remote", "?aveWindow=secondary"].map(ownsMainLayout)).toEqual([true, true, false]);
  });
});
