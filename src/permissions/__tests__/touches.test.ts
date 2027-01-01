import { describe, expect, it } from "vitest";
import type { PermissionPathEvidence } from "../sensitive-paths.js";
import { isPlainProjectPath, judgeTouches } from "../touches.js";

const touch = (facts: Partial<PermissionPathEvidence> = {}): PermissionPathEvidence => ({
  lexical: "/work/a.md", canonical: "/work/a.md", effect: "read", secret: null, admissionDenial: null, protectedControl: undefined, projectEscape: false, ...facts,
});
const escapeReason = "leaves";

describe("the judge for what a call touches", () => {
  it("names the first reason: of the first path, and there a root's deletion, the way out, the protected entry", () => {
    const all = touch({ lexical: "/work", canonical: "/work", effect: "write", deleteIntent: true, projectEscape: true, protectedControl: ".git" });
    const judge = (...touches: PermissionPathEvidence[]) => judgeTouches(touches, { escapeReason, deleteRoots: ["/work"] }).floor?.code;
    expect(judge(touch(), all)).toBe("critical-delete");
    expect(judge(touch({ ...all, deleteIntent: undefined }))).toBe("project-escape");
    expect(judge(touch({ ...all, deleteIntent: undefined, parentPathOnly: true }))).toBe("protected-path");
    expect(judge(touch({ protectedControl: ".git", effect: "write" }), all)).toBe("protected-path");
    expect(judge(touch())).toBeUndefined();
  });

  it("counts a secret only where it is read, and keeps the first pattern", () => {
    expect(judgeTouches([touch({ secret: ".env", effect: "write" })], { escapeReason }).readsSecret).toBe(false);
    expect(judgeTouches([touch({ secret: ".env" }), touch({ secret: "id_rsa" })], { escapeReason })).toMatchObject({ readsSecret: true, secretPattern: ".env" });
  });

  it("holds every spelling of a path against the project", () => {
    const contains = (path: string) => path.startsWith("/work/");
    expect(isPlainProjectPath(touch(), contains)).toBe(true);
    for (const facts of [{ runtimePath: "/other/a.md" }, { canonical: "/work/.git/config" }, { secret: ".env" }, { projectEscape: true, parentPathOnly: true as const }]) {
      expect(isPlainProjectPath(touch(facts), contains), JSON.stringify(facts)).toBe(false);
    }
  });
});
