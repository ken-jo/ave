import { expect, it } from "vitest";
import type { SkillStore } from "../../main/skill-store.js";
import { createSkillListTool } from "../skill-list.js";

const skills = Array.from({ length: 200 }, (_, index) => ({ name: `skill-${index}`, description: `${"word ".repeat(60)}${index}`, triggers: index === 7 ? ["영수증", "receipt"] : [] }));
const ask = async (input: unknown) => {
  const { output } = await createSkillListTool({ listCatalogSync: () => skills } as unknown as SkillStore).execute(input, { cwd: "/" } as never);
  return { output, answer: JSON.parse(output) as { names?: string[]; skills?: typeof skills } };
};

it("names every skill without their descriptions when nothing is asked for", async () => {
  for (const input of [{}, null, { query: " " }]) {
    const { output, answer } = await ask(input);
    expect(answer).toEqual({ names: skills.map(({ name }) => name) });
    expect(output.length).toBeLessThan(4_000);
  }
});

it("answers a query with the best matches in full, and never with all of them", async () => {
  expect((await ask({ query: "영수증 정리" })).answer).toEqual({ skills: [skills[7]] });
  expect((await ask({ query: "skill-12" })).answer.skills).toEqual([skills[12]]);
  expect((await ask({ query: "word" })).answer.skills).toHaveLength(10);
  expect((await ask({ query: "nothing like it" })).answer.skills).toEqual([]);
});
