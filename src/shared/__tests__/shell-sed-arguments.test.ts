import { describe, expect, it } from "vitest";

import { classifySedArgumentSlots } from "../shell-sed-arguments.js";

const read = (...args: string[]) => classifySedArgumentSlots(["sed", ...args]);
const files = (...args: string[]) => read(...args).extraCandidates.map(({ value, effect }) => `${effect ?? "read"} ${value}`);

describe("sed arguments that only read", () => {
  it.each([
    [["-n", "1,20p", "f"]], [["-n", "/a/,/b/p", "f"]], [["-E", "s/(a)/\\1/", "f"]], [["-nE", "s/(a)/\\1/p", "f"]],
    [["s/a/\\\nb/", "f"]], [["-e", "/a/{:a", "-e", "n;ba }", "f"]], [["p", "-"]], [["-e", ":a", "-e", "N", "-e", "$!ba", "f"]], [["-e", "/a/{", "-e", "d", "-e", "}", "f"]], [["-es/a/b/", "f"]], [["-n", "-e1p", "f"]],
    [["-z", "s/\\n/ /g", "f"]], [["-s", "-n", "$p", "a", "b"]],
    [["0~3d"]], [["2,+4d"]], [["$!N;P;D"]], [["\\,a/b,d"]], [["s/a/b/2gp;s,c,d,I"]], [["s/[[:space:]]*$//"]], [["s/[^/]*$//"]], [["s/[/]/_/"]], [["/[/]b/p"]], [["s/[[:alpha:]/]*$/Z/"]], [["s/[]/]/_/"]], [["s/[^]/]/_/"]], [["s/[/;]/_/"]], [["/[^\\/]/!d"]], [["1,3{/a/d;s/b/c/;}"]],
    [["b end;s/a/b/;:end"]], [["y/a;w/b;r/"]], [[":a;N;$!ba;s/\\n/ /g"]],
  ])("%j", (args) => {
    expect(read(...args)).toMatchObject({ readOnly: true, inPlace: false, extraCandidates: [], nestedCommands: [], dynamicExecution: null });
  });
});

describe("sed arguments that are not proven to read", () => {
  it.each<[string[], string[]]>([
    [["/x/Iw out", "f"], ["write out"]],
    [["/x/I,/y/MW out", "f"], ["write out"]],
    [["/x/ Iw out", "f"], []],
    [["-ne", "p", "-ne", "w out", "f"], ["write out"]],
    [["-nf", "script", "f"], ["read script"]],
    [["-l", "5", "w out", "f"], ["write out"]],
    [["-l", "p", "w out", "f"], ["write out"]],
    [["-i", "", "w out", "f"], ["write out"]],
    [["f", "-e", "w out"], ["write out"]],
    [["s/[/]/w out/p"], ["write out/p"]],
    [["-e", "a\\", "-e", "text", "-e", "w out"], ["write out"]],
    [["a\\\\\nw out"], ["write out"]],
    [["a\\\nw out"], ["write out"]],
    [["a\\ \nw out"], ["write out"]],
    [["i\\\t\r\nhi\\\nr in"], ["read in"]],
    [["1a text"], []],
    [["--expression=p", "f"], []],
    [["p", "f", "-n"], []],
    [["-n", "p", "--", "-f"], []],
    [["l 5"], []],
    [["# w comment\np"], []],
    [["s/[/]/;r in/"], ["read in/"]],
    [["/[/w out]/p"], ["write out]/p"]],
    [["s/[a/b/"], []],
    [["/[a/p"], []],
    [["s/[/]/\\\n/"], []],
    [[":a;s/b/\\\nc/"], []],
    [["-e", "s/a/\\", "-e", "b/", "f"], []],
    [["-e", "s/a/\\", "-e", "w out", "-e", "/", "f"], ["write out"]],
    [["-e", "y/a\\", "-e", "w out", "f"], ["write out"]],
    [[":a;w x"], ["write x"]],
    [["b;w x"], ["write x"]],
    [["t}w x"], ["write x"]],
    [[":a}w x"], ["write x"]],
    [["-e", ":a", "-e", "w x", "f"], ["write x"]],
    [["-e", "b", "-e", "w x", "f"], ["write x"]],
    [["-e", "ba", "-f", "script", "-e", ":a", "f"], ["read script"]],
    [["-z", "w out", "-e", "p", "f"], ["write out"]],
    [["w out", "--expression=p", "f"], ["write out"]],
    [["w out\nF1", "-e", "p", "f"], ["write out"]],
    [["z"], []],
    [["F"], []],
    [["s/a\\\nb/c/"], []],
    [["y/a\\\n/bc/"], []],
    [["# note\\\np"], []],
    [["p # note \\\nw out"], ["write out"]],
    [["-s", "--file=script", "f"], ["read script"]],
    [["-e", "a\\", "-e", "text", "f"], []],
    [["-e", "a\\", "-e", "w out", "f"], ["write out"]],
    [["-e", "i\\", "-e", "r in", "f"], ["read in"]],
    [["-e", "c\\\nhi\\", "-e", "w out", "f"], ["write out"]],
    [["-e", "a hi\\", "-e", "w out", "f"], ["write out"]],
    [["-e", "a\\", "-e", "s/a/b\\", "-e", "c/w out", "f"], ["write out"]],
    [["-e", "s/a/b\\", "-e", "/;w out", "f"], ["write out"]],
    [["-e", "a\\", "-f", "script", "-e", "w out", "f"], ["read script", "write out"]],
  ])("%j", (args, expected) => {
    expect(read(...args).readOnly).toBe(false);
    expect(files(...args)).toEqual(expected);
  });

  it("returns the commands that a script runs", () => {
    for (const args of [["/x/Ie id", "f"], ["-l", "5", "1e id", "f"], ["-ne", "p", "-ne", "1e id", "f"], ["-e", "a\\", "-e", "1e id", "f"]]) {
      expect(read(...args)).toMatchObject({ readOnly: false, nestedCommands: [{ value: "id" }] });
    }
    for (const script of ["s/[/]/e/", "s/[/]/;e id/"]) expect(read(script, "f").readOnly, script).toBe(false);
    expect(read("s/a/b/pe").dynamicExecution).toEqual(expect.any(String));
  });

  it("reports an unknown write target for options outside the grammar", () => {
    for (const args of [["--exp=p", "f"], ["--fil=script", "f"], ["--unknown", "p"], ["-Y", "p"], ["-e"], ["-i.d/x", "p", "f"], ["p", "f", "--exp=w out"]]) {
      expect(read(...args), args.join(" ")).toMatchObject({ readOnly: false, unknownWriteTarget: expect.any(String), dynamicExecution: expect.any(String) });
    }
  });

  it("does not call possible text an unknown script", () => {
    for (const script of ["1i\\\nbase = {", "a\\\nsome text\\\nvalue: 1", "1a\\ \nbar", "$a added", "c\\\n/not/ closed"]) {
      expect(read("-i", script, "f"), script).toMatchObject({ readOnly: false, extraCandidates: [], dynamicExecution: null });
      expect(read("-i", script, "f"), script).not.toHaveProperty("unreadProgram");
    }
    expect(read("1a\\\ntext\nv", "f")).toHaveProperty("unreadProgram");
  });

  it("runs nothing from the lines that every sed takes as text", () => {
    for (const script of ["3a\\\necho \"$x\" >> \"$OUT\"", "3i\\\ne", "c\\\ns/x/y/e", "a\\\none\\\ne id", "a \\\ne id"]) {
      expect(read("-i", script, "f"), script).toMatchObject({ readOnly: false, nestedCommands: [], dynamicExecution: null });
    }
    expect(files("-i", "3a\\\ntext\nw out", "f")).toEqual(["write out"]);
    for (const args of [["a\\\ntext\n1e id", "f"], ["a\\\ntext\\\\\n1e id", "f"], ["a\\ \n1e id", "f"], ["-e", "a\\", "-e", "1e id", "f"], ["-e", "a\\\ntext\\", "-e", "1e id", "f"]]) {
      expect(read(...args), args.join(" ")).toMatchObject({ readOnly: false, nestedCommands: [{ value: "id" }] });
    }
  });

  it("reports a script outside the grammar", () => {
    for (const args of [["v", "f"], ["s/a/b", "f"], ["b missing", "f"], ["/x/ Iw out", "f"], ["-l", "p", "/x/ Iw out", "f"]]) {
      expect(read(...args), args.join(" ")).toMatchObject({ readOnly: false, unreadProgram: expect.any(String) });
    }
  });

  it.each([
    [["-i", "s/a/b/", "web/x.ts"]], [["-i.bak", "s/a/b/", "f"]], [["-i", "", "s/a/b/", "f"]], [["-I", "", "s/a/b/", "f"]], [["-nEi", "p", "f"]],
    [["--in-place", "p", "f"]], [["--in-place=.bak", "p", "f"]], [["p", "f", "-i"]], [["-i", "-e", "s/a/b/", "f"]],
  ])("recognizes an in-place edit in %j", (args) => {
    expect(read(...args)).toMatchObject({ readOnly: false, inPlace: true, extraCandidates: [], dynamicExecution: null });
    expect(read(...args)).not.toHaveProperty("unreadProgram");
  });
});
