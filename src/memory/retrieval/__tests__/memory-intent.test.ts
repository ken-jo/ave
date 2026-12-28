import { describe, expect, it } from "vitest";
import { shouldSkipAutomaticMemory } from "../memory-intent.js";

describe("automatic memory intent", () => {
  it.each([
    "Explain how tides form.",
    "How many chambers does a human heart have?",
    "What is the difference between hail and sleet?",
    "Could you recommend a beginner puzzle?",
    "What causes snow to form?",
    "Sketch a mobile navigation bar.",
    "Explain how a database index works.",
    "How can I brew a better coffee?",
    "장비를 고를 때 뭘 확인하면 좋아?",
    "버튼을 위한 색상 조합을 세 가지 제시해 줘.",
    "데이터베이스 종류가 어떻게 다른지 설명해 주세요.",
    "사막에 비가 적은 이유를 설명해 주세요.",
    "계절은 왜 바뀌나요?",
    "초보자를 위한 종이접기 추천해줘",
  ])("recognizes a self-contained request: %s", (query) => {
    expect(shouldSkipAutomaticMemory(query)).toBe(true);
  });

  it.each([
    "What is the deploy command?",
    "Explain the build rules",
    "What is the release date?",
    "What is the preferred answer format?",
    "What is our plan for the next milestone?",
    "What is the API key rotation schedule?",
    "Explain how our database works.",
    "How do I run a deployment?",
    "Explain how the editor settings work.",
    "배포 명령어 세 가지를 나열해 줘.",
    "Sketch a diagram of this service.",
    "우리가 정한 색상 조합을 나열해 줘.",
    "Explain the earlier choice.",
    "Explain how that works.",
    "What is turquoise?",
    "Which is it?",
    "Write it again please",
    "이 프로젝트 배포 규칙 알려줘",
    "배포 명령어 알려줘",
    "그 기준 다시 설명해 줘",
    "내 스타일에 맞춰 추천해줘",
    "아까 정한 설정은 뭐야?",
    "테스트 실행",
    "Explain this expression\n2 + 2",
    "Describe the result of `refresh()`",
  ])("keeps personal, technical or ambiguous input eligible: %s", (query) => {
    expect(shouldSkipAutomaticMemory(query)).toBe(false);
  });
});
