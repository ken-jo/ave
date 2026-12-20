import { describe, expect, it } from "vitest";
import { createTextNormalizer, DEFAULT_TEXT_NORMALIZER_ID, registerTextNormalizer, type TextNormalizer } from "../text-normalizer.js";

const normalizer = createTextNormalizer(DEFAULT_TEXT_NORMALIZER_ID);
const terms = (text: string) => normalizer.terms(text);

describe("default memory text normalizer", () => {
  it("strips Korean particles and noun-attached endings so inflected forms share a stem", () => {
    expect(terms("테스트를 실행하려면?")).toEqual(["테스트를", "테스트", "실행하려면", "실행"]);
    expect(terms("테스트 실행")).toEqual(["테스트", "실행"]);
    expect(terms("배포는 누가 승인해?")).toEqual(expect.arrayContaining(["배포", "승인"]));
    expect(terms("서버에서는")).toEqual(["서버에서는", "서버"]);
    // Two successive strips: 언제부터야 → 언제부터 → 언제.
    expect(terms("휴가가 언제부터야")).toEqual(["휴가가", "휴가", "언제부터야", "언제부터", "언제"]);
  });

  it("keeps two-syllable words whole instead of cutting them to one syllable", () => {
    expect(terms("회의 결과 효과")).toEqual(["회의", "결과", "효과"]);
    expect(terms("회의를")).toEqual(["회의를", "회의"]);
  });

  it("folds English inflections to one stem for notes and queries alike", () => {
    const stem = (word: string) => terms(word).at(-1);
    expect(stem("meetings")).toBe(stem("meeting"));
    expect(stem("meeting")).toBe("meet");
    expect(stem("scheduled")).toBe(stem("schedule"));
    expect(stem("logging")).toBe("log");
    expect(stem("running")).toBe("run");
    expect(stem("policies")).toBe("policy");
    expect(stem("branches")).toBe(stem("branch"));
    expect(stem("named")).toBe(stem("names"));
    // The surface form stays next to the stem, so an exact word still matches exactly.
    expect(terms("deployed")).toEqual(["deployed", "deploy"]);
  });

  it("applies NFKC and case folding before segmentation", () => {
    expect(terms("ＡＢＣ")).toEqual(["abc"]);
    expect(terms("ﬁle")).toEqual(["file", "fil"]);
    expect(terms("STRASSE Straße")).toEqual(["strasse", "strass", "strasse", "strass"]);
    expect(terms("㈜회사")).toEqual(expect.arrayContaining(["회사"]));
  });

  it("segments Chinese and Japanese into words without spaces and keeps single ideographs", () => {
    expect(terms("我喜欢喝咖啡")).toEqual(expect.arrayContaining(["喜欢", "咖啡"]));
    const japanese = terms("東京都に住んでいます");
    expect(japanese).toContain("東京");
    expect(japanese.length).toBeGreaterThan(2);
  });

  it("splits mixed-script text on punctuation the same way on every runtime", () => {
    expect(terms("bun run test:vitest 로 실행한다")).toEqual(["bun", "run", "test", "vitest", "실행한다", "실행"]);
    expect(terms("vi.mock 을 지원")).toEqual(["vi", "mock", "지원"]);
    expect(terms("p95 응답 300ms")).toEqual(["p95", "응답", "300ms"]);
  });

  it("drops one-letter Latin and Hangul words, punctuation and empty input", () => {
    expect(terms("a I 뭐 ? ! ...")).toEqual([]);
    expect(terms("")).toEqual([]);
  });
});

describe("text normalizer registry", () => {
  it("serves a registered adapter by id, so an analyser can replace the default without code changes elsewhere", () => {
    const adapter: TextNormalizer = { id: "test-whitespace", version: 3, terms: (text) => text.split(/\s+/).filter(Boolean) };
    registerTextNormalizer("test-whitespace", () => adapter);
    expect(createTextNormalizer("test-whitespace").terms("a b")).toEqual(["a", "b"]);
    expect(() => registerTextNormalizer("test-whitespace", () => adapter)).toThrow(/already registered/);
  });

  it("fails clearly for an unknown id or an adapter that reports another id", () => {
    expect(() => createTextNormalizer("missing-normalizer")).toThrow(/unknown text normalizer/);
    registerTextNormalizer("test-mislabelled", () => ({ id: "other", version: 1, terms: () => [] }));
    expect(() => createTextNormalizer("test-mislabelled")).toThrow(/reported id other/);
  });
});
