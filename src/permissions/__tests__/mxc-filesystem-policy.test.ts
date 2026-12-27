import { describe, expect, it } from "vitest";
import { assertMxcFilesystemPolicy } from "../mxc-filesystem-policy.js";

const EMPTY_GRANTS = { readwrite: [], readonly: [], denied: [] };

describe("container filesystem policy", () => {
  it.each(["C:\\", String.raw`D:\folder\..`, "/tmp/runtime", String.raw`\\server\share\runtime`])(
    "refuses root content and non-drive paths: %s", (root) => {
      expect(() => assertMxcFilesystemPolicy({ ...EMPTY_GRANTS, readonly: [root] })).toThrow();
    },
  );

  it("refuses unadmitted entries and denied ancestor conflicts", () => {
    expect(() => assertMxcFilesystemPolicy({ ...EMPTY_GRANTS, readonly: [String.raw`C:\runtime`] },
      [String.raw`D:\outside`])).toThrow("already be admitted");
    expect(() => assertMxcFilesystemPolicy({ ...EMPTY_GRANTS,
      readonly: [String.raw`C:\protected\runtime`], denied: [String.raw`C:\protected`],
    })).toThrow("conflicts");
  });

  it("checks entry ancestors again when a later request changes a deny", () => {
    const denied = Array.from({ length: 24 }, (_, index) => `C:\\runtime\\data${index}`);
    const grants = { ...EMPTY_GRANTS, readonly: ["C:\\runtime"], denied };
    const entries = ["C:\\runtime\\data\\bin"];
    expect(() => assertMxcFilesystemPolicy(grants, entries)).not.toThrow();
    denied[12] = "c:/RUNTIME/data/";
    expect(() => assertMxcFilesystemPolicy(grants, entries)).toThrow("conflicts");
    denied[12] = "C:\\runtime\\data12";
    expect(() => assertMxcFilesystemPolicy(grants, entries)).not.toThrow();
  });
});
