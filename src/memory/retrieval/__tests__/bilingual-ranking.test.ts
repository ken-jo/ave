import { expect, it } from "vitest";
import { balanceBilingualMatches } from "../bilingual-ranking.js";

function pools(queryKorean: boolean, translationScores = [0.81, 0.79]) {
  const source = queryKorean ? "ko" : "en";
  const other = queryKorean ? "en" : "ko";
  const group = (script: string, values: number[]) => values.map((score, i) => ({ filename: script + i, score }));
  const literal = group(source, [0.93, 0.92, 0.91, 0.9, 0.89, 0.88, 0.87, 0.7]);
  const translated = group(other, [...translationScores, 0.73, 0.72, 0.71, 0.7, 0.69, 0.68]);
  const scores = [...literal, ...translated].sort((a, b) => b.score - a.score);
  const ranked = literal.slice(0, 7).map((hit) => hit.filename);
  const leaders = translated.slice(0, 2).map((hit) => hit.filename);
  const balance = (keys = ranked, words = ranked, hits = scores) => balanceBilingualMatches(
    keys, words, hits, (key) => key.startsWith("ko"), 0.82, 0.04, queryKorean,
  );
  return { ranked, leaders, scores, balance };
}

it.each([true, false])("protects a translation and a strong runner-up with Korean query = %s", (korean) => {
  const { ranked, leaders, balance } = pools(korean, [0.84, 0.83]);
  const original = ranked.slice();
  expect(balance()).toEqual([ranked[0], ...leaders]);
  expect(ranked).toEqual(original);
});

it("does not duplicate leaders or include an unsupported runner-up", () => {
  const { ranked, leaders, balance } = pools(false);
  const input = [...ranked.slice(0, 1), ...leaders.slice(1), ...ranked.slice(1, 4), ...leaders.slice(0, 1), ...ranked.slice(4)];
  expect(balance(input)).toEqual([ranked[0], leaders[0]]);
});

it("reserves one slot if only one translation clears the score threshold", () => {
  const { ranked, leaders, balance } = pools(true, [0.81, 0.74]);
  expect(balance()).toEqual([ranked[0], leaders[0]]);
});

it("does not displace literal matches for translations below threshold", () => {
  const { ranked, balance } = pools(false, [0.74, 0.74]);
  expect(balance()).toEqual(ranked.slice(0, 6));
});

it("keeps a fourth pure vector result only with a stronger score", () => {
  const { ranked, leaders, balance } = pools(true);
  expect(balance(ranked, [])).toEqual([...ranked.slice(0, 4), ...leaders]);
  const nearFloor = pools(true);
  for (const hit of nearFloor.scores.slice(3, 7)) hit.score = 0.83;
  expect(nearFloor.balance(ranked, [])).toEqual([...ranked.slice(0, 3), ...leaders]);
});

it("allows a third slot in sparse results only when there is literal evidence", () => {
  const { ranked, balance } = pools(false, [0.84, 0.83]);
  expect(balance(ranked.slice(0, 2))).toHaveLength(3);
  expect(balance(ranked.slice(0, 2), [])).toHaveLength(2);
});

it.each(["ko", "en"])("leaves the ranking intact with fewer than eight %s notes", (script) => {
  const { scores, ranked, balance } = pools(false);
  expect(balance(ranked, [], scores.filter((hit) => hit.filename !== script + 7))).toBe(ranked);
});
