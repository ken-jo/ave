import { describe, expect, it } from "vitest";
import { memoryConcepts } from "../memory-concepts.js";

describe("memory concept matching", () => {
  it.each([
    ["코드 검토했어요", "code reviews", "code-review"],
    ["통합테스트를", "integration testing", "integration-test"],
    ["로깅하도록", "logging", "logging"],
    ["배송되었나요", "shipment", "shipping"],
    ["재택근무해요", "working remotely", "remote-work"],
    ["계약 갱신합니다", "contract renewal", "renewal"],
    ["영수증으로는", "receipts", "receipt"],
    ["세금계산서만", "tax invoice", "tax-invoice"],
    ["배송지에서는", "shipping address", "delivery-address"],
    ["운송장 번호가", "tracking number", "tracking-number"],
    ["높임말로", "polite speech", "formal-speech"],
    ["글자 크기는", "font size", "font-size"],
    ["화면낭독기로", "screen reader", "screen-reader"],
    ["어두운 테마", "dark-mode", "dark-theme"],
    ["완전 채식을", "vegan", "vegan"],
    ["디카페인으로", "decaffeinated", "decaf"],
  ])("maps %s and %s to just %s", (ko, en, id) => {
    expect(memoryConcepts(ko)).toEqual([id]);
    expect(memoryConcepts(en)).toEqual([id]);
  });

  it("returns each concept once in first-mention order across scripts and spellings", () => {
    expect(memoryConcepts("ＦＯＮＴＳ, 서체·글꼴! COLOUR colors, 폰트. 이메일과 E-mail")).toEqual(["font", "color", "email"]);
    expect(memoryConcepts("회의를 meeting 회의")).toEqual(["meeting"]);
  });

  it("keeps compound terms separate from adjacent broader topics", () => {
    expect(memoryConcepts("회의록, 회의, meeting minutes")).toEqual(["meeting-minutes", "meeting"]);
    expect(memoryConcepts("로그인과 로그 레벨, 로그")).toEqual(["login", "log-level", "logging"]);
    expect(memoryConcepts("Shipping fee, shipment, shipping-address")).toEqual(["shipping-cost", "shipping", "delivery-address"]);
  });

  it("does not infer facts, negation, or permission from a topic match", () => {
    expect(memoryConcepts("배포하지 마세요")).toEqual(memoryConcepts("배포하세요"));
    expect(memoryConcepts("not a hotel")).toEqual(["hotel"]);
  });

  it.each([
    "contest latest protest test_case database2 backupsold premeeting",
    "회의적 색상표 계약사항 재고품 반말투 업무계획서 배송기사",
    "dark, mode / public\ntransit / screen.reader / unit_test",
    "work new review branch sign light dark record leave quote due datebook",
    "언어학 개발자팀 사용자 문서 좋아합니다 중요합니다",
    "Korean food and English breakfast",
    "Remove quotation marks from the answer",
    "영수증했다 호텔해주세요 비건되면",
    "",
  ])("avoids ambiguous words, substrings and unrelated suffixes in %s", text => {
    expect(memoryConcepts(text)).toEqual([]);
  });
});
