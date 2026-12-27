import { expect, it } from "vitest";
import { TOPIC_TERMS } from "../topic-terms.js";

it("gives each topic an English and a Korean expression the phrase matcher can read", () => {
  expect(Object.keys(TOPIC_TERMS).length).toBeGreaterThan(0);
  for (const [id, terms] of Object.entries(TOPIC_TERMS)) {
    expect(id).toMatch(/^[a-z]+(?:-[a-z]+)*$/);
    expect(terms.some((term) => /^[a-z]/.test(term)), id).toBe(true);
    expect(terms.some((term) => /^[가-힣]/u.test(term)), id).toBe(true);
    for (const term of terms) {
      expect(term, id).toMatch(/^(?:[a-z]+(?: [a-z]+)?|[가-힣]+(?: [가-힣]+)?)$/u);
    }
  }
});

it("keeps a single owner for each spelling, including verbal nouns and joined Korean phrases", () => {
  const owners = new Map<string, string>();
  for (const [id, terms] of Object.entries(TOPIC_TERMS)) {
    for (const term of terms) {
      const stem = term.replace(/하다$/u, "");
      const spelling = /[가-힣]/u.test(stem) ? stem.replace(" ", "") : stem;
      expect(owners.get(spelling), `${id}: ${term}`).toBeUndefined();
      owners.set(spelling, id);
    }
  }
});
