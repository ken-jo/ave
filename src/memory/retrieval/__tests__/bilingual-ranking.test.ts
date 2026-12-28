import { expect, it } from "vitest";
import { balanceBilingualMatches } from "../bilingual-ranking.js";

function pools(
  queryKorean: boolean,
  translationScores = [0.81, 0.79],
  literalScores = [0.93, 0.92, 0.91, 0.9, 0.89, 0.88, 0.87, 0.7],
) {
  const source = queryKorean ? "ko" : "en";
  const other = queryKorean ? "en" : "ko";
  const group = (script: string, values: number[]) => values.map((score, i) => ({ filename: script + i, score }));
  const literal = group(source, literalScores);
  const translated = group(other, translationScores.length === 2 ? [...translationScores, 0.73, 0.72, 0.71, 0.7, 0.69, 0.68] : translationScores);
  const scores = [...literal, ...translated].sort((a, b) => b.score - a.score);
  const ranked = literal.slice(0, 7).map((hit) => hit.filename);
  const leaders = translated.slice(0, 2).map((hit) => hit.filename);
  const balance = (keys = ranked, words = ranked, hits = scores, query = queryKorean ? "질문" : "question") => balanceBilingualMatches(
    keys, words, hits, (key) => key.startsWith("ko"), 0.82, 0.04, query,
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

it.each([true, false])("trims only alternatives in the winning script on clear agreement (Korean = %s)", (korean) => {
  const { ranked, leaders, balance } = pools(korean, [0.86, 0.83], [0.93, 0.89, 0.87, 0.86, 0.81, 0.8, 0.79, 0.78]);
  expect(balance()).toEqual([ranked[0], ...leaders]);
  expect(balance(ranked, ranked.slice(1))).toContain(ranked[1]);
});

it("abstains on a flat high-scoring neighborhood without literal or personal context", () => {
  const { ranked, scores, balance } = pools(true, [0.8, 0.77], [0.85, 0.848, 0.846, 0.844, 0.84, 0.83, 0.82, 0.81]);
  expect(balance(ranked, [])).toEqual([]);
  expect(balance(ranked, [], scores, "우리가 정했던 기준은?")).toContain(ranked[0]);
  expect(balance(ranked, ranked.slice(0, 1))).toContain(ranked[0]);
});

it("retains strong translations when only the query script has a flat neighborhood", () => {
  const { ranked, balance, leaders } = pools(false, [0.86, 0.77], [0.87, 0.868, 0.866, 0.864, 0.86, 0.85, 0.84, 0.83]);
  expect(balance(ranked, [])).toContain(leaders[0]);
});

it("does not spend the page on a flat crowd of marginal guesses for a personal question", () => {
  const { ranked, scores, balance } = pools(false,
    [0.79, 0.789, 0.782, 0.78, 0.77, 0.76, 0.75, 0.74],
    [0.832, 0.831, 0.829, 0.826, 0.81, 0.8, 0.798, 0.781]);
  const query = "Do you remember our delivery instructions?";
  expect(balance(ranked, [], scores, query)).toEqual([]);
  expect(balance(ranked, [ranked[0]], scores, query)).toContain(ranked[0]);
  const pair = pools(false,
    [0.79, 0.789, 0.782, 0.78, 0.77, 0.76, 0.75, 0.74],
    [0.832, 0.831, 0.818, 0.815, 0.81, 0.8, 0.798, 0.781]);
  expect(pair.balance(pair.ranked.slice(0, 2), [], pair.scores, query)).toEqual(pair.ranked.slice(0, 2));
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

it("abstains on a weak flat neighborhood unless the literal and semantic leaders agree", () => {
  const { ranked, balance } = pools(true, [0.72, 0.71], [0.81, 0.808, 0.805, 0.804, 0.8, 0.79, 0.78, 0.77]);
  expect(balance(ranked, ranked.slice(1))).toEqual([]);
  expect(balance(ranked, ranked.slice(0, 1))).toEqual(ranked.slice(0, 1));
});

it("retains the literal leader below the absolute floor while pruning an unsupported tail", () => {
  const { balance } = pools(true, [0.72, 0.71], [0.84, 0.836, 0.834, 0.832, 0.83, 0.828, 0.82, 0.813]);
  const ranked = ["ko2", "ko1", "ko3", "ko7", "ko0", "ko5"];
  const selected = balance(ranked, ["ko7", "ko5", "ko2"]);
  expect(selected).toContain("ko7");
  expect(selected).not.toContain("ko5");
});

it("keeps close, literal-supported neighbors of a borderline winner in both scripts", () => {
  const { balance } = pools(false, [0.81, 0.74], [0.835, 0.829, 0.822, 0.811, 0.79, 0.78, 0.77, 0.76]);
  const ranked = ["en0", "en1", "en2", "en3", "ko0"];
  expect(balance(ranked, ["en0", "en2"])).toEqual(["en0", "ko0", "en2"]);
});

it("keeps a translated runner-up below the script margin only with literal and fused evidence", () => {
  const { balance } = pools(true,
    [0.824, 0.803, 0.8, 0.78, 0.769, 0.75, 0.74, 0.73],
    [0.852, 0.849, 0.829, 0.82, 0.802, 0.78, 0.77, 0.76],
  );
  const ranked = ["ko1", "ko0", "en0", "en1", "ko2"];
  const words = ["ko1", "en0", "en1"];
  expect(balance(ranked, words)).toContain("en1");
  expect(balance(ranked, words.slice(0, 2))).not.toContain("en1");
  expect(balance(ranked.slice(0, 3), words)).not.toContain("en1");
});

it("preserves a sparse literal pair near the fused lead, without reviving a distant match", () => {
  const { balance } = pools(false, [0.72, 0.71], [0.833, 0.83, 0.828, 0.825, 0.82, 0.816, 0.812, 0.785]);
  const ranked = ["en3", "en0", "en6", "en7"];
  expect(balance(ranked, ["en3", "en6"])).toContain("en6");
  expect(balance(["en3", "en0", "en7"], ["en3", "en7"])).not.toContain("en7");
});
