import { describe, expect, it } from "vitest";
import { createShellExecutableGuard } from "../shell-executable-guard.js";

describe("saved shell rule executable guard", () => {
  function guardAndRecords() {
    const guard = createShellExecutableGuard("'sort'", "'/c/tools/sort.exe'", "");
    const token = guard.script.match(/ave-executable-[\da-f-]+:/)?.[0];
    expect(token).toBeDefined();
    return { guard, refused: `${token}0`, accepted: `${token}1` };
  }

  it("checks the resolved executable pathname before the command", () => {
    const { guard } = guardAndRecords();
    expect(guard.script).toContain("if [[ $(builtin type -t -- 'sort') == file && $(builtin type -P -- 'sort') -ef '/c/tools/sort.exe' ]]; then ");
    expect(guard.script).toMatch(/else .*exit 126; fi; $/);
  });

  it("recognizes the pre-execution refusal even when stderr splits the record", () => {
    const { guard, refused } = guardAndRecords();
    expect(guard.stderr(Buffer.from(`startup\n${refused.slice(0, 12)}`)).toString()).toBe("startup\n");
    expect(guard.stderr(Buffer.from(refused.slice(12)))).toHaveLength(0);
    expect(guard.flush()).toHaveLength(0);
    expect(guard.refusalOutcome(126)).toEqual({ kind: "not-run", reason: "denied" });
    expect(guard.refusalOutcome(0)).toBeUndefined();
  });

  it("treats status 126 and stderr from an admitted command as ordinary command output", () => {
    const { guard, refused, accepted } = guardAndRecords();
    expect(guard.stderr(Buffer.from(accepted + refused)).toString()).toBe(refused);
    expect(guard.refusalOutcome(126)).toBeUndefined();
  });
});
