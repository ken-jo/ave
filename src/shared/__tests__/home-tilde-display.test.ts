import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { homeAsTilde } from "../home-tilde.js";

describe("a path in the person's home, as a screen shows it", () => {
  it("reads from ~/, and leaves every other text as it is", () => {
    const home = homedir();
    expect(homeAsTilde(home)).toBe("~");
    expect(homeAsTilde(join(home, ".config", "ave", "hooks", "notify.sh")).replaceAll("\\", "/")).toBe("~/.config/ave/hooks/notify.sh");
    expect(homeAsTilde(`${home}-other/file`)).toBe(`${home}-other/file`);
    expect(homeAsTilde("node")).toBe("node");
    expect(homeAsTilde("/opt/tools/check.sh")).toBe("/opt/tools/check.sh");
  });
});
