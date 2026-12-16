import type { Picture, Point } from "./content";
import type { Locale } from "./i18n";

/** Copy for the download, docs index, changelog and not-found pages, and shared UI words. */

export interface PagesCopy {
  download: {
    title: string;
    lead: string;
    pending: string;
    get: string;
    setup: string;
    after: { eyebrow: string; title: string; body: string; points: Point[]; pic: Picture; start: string };
  };
  docs: { title: string; lead: string; pages: string };
  changelog: { title: string; lead: string };
  notFound: { title: string; lead: string; home: string };
  ui: {
    copy: string;
    copied: string;
    prev: string;
    next: string;
    faq: string;
    downloadStep: string;
    nextSteps: string;
  };
}

const ko: PagesCopy = {
  download: {
    title: "Ave 내려받기",
    lead: "운영체제에 맞는 설치 파일을 받고 첫 대화를 시작하세요.",
    pending: "다운로드할 수 없음",
    get: "설치 파일 받기",
    setup: "설치 단계",
    after: {
      eyebrow: "설치한 다음",
      title: "환영 창에서 연결 방법을 고르세요",
      body: "설정 → 모델에서 연결을 추가하거나 바꿀 수 있습니다. 첫 답장을 받으면 시작하기 탭의 체크리스트에 표시됩니다.",
      points: [
        ["API 키.", "OpenAI, Claude, Gemini, OpenRouter는 키를 넣고 저장합니다."],
        ["직접 띄운 서버.", "OpenAI 호환 엔드포인트의 주소를 넣으면 모델 목록을 받아 옵니다."],
        ["구독.", "ChatGPT 요금제나 Claude 구독으로 로그인할 수 있습니다."],
      ],
      pic: { k: "settings-model", alt: "모델 설정 화면. OpenAI 호환 제공자가 연결됨으로 표시되고 추론과 대체 체인 설정이 이어지는 화면" },
      start: "첫 실행부터 첫 대화까지의 단계는 시작하기 문서에 있습니다.",
    },
  },
  docs: {
    title: "Ave 문서",
    lead: "첫 대화를 시작하고, 문서를 검색하고, 작업 보드에 반복할 일을 등록해 보세요. 명령을 실행하기 전에는 권한과 격리 설정을 확인하세요.",
    pages: "문서 목록",
  },
  changelog: {
    title: "변경 기록",
    lead: "업데이트 전 확인할 설정과 승인 규칙부터 새 기능과 수정 사항까지, 최신 버전부터 살펴보세요.",
  },
  notFound: {
    title: "찾는 페이지가 없습니다",
    lead: "주소를 확인하거나 문서에서 필요한 기능을 찾아보세요.",
    home: "홈으로",
  },
  ui: {
    copy: "복사",
    copied: "복사됨",
    prev: "이전",
    next: "다음",
    faq: "자주 묻는 질문",
    downloadStep: "운영체제별 설치와 첫 실행 안내",
    nextSteps: "이어서 읽기",
  },
};

const en: PagesCopy = {
  download: {
    title: "Download Ave",
    lead: "Choose the installer for your computer and start your first conversation.",
    pending: "Download unavailable",
    get: "Get the installer",
    setup: "Setup steps",
    after: {
      eyebrow: "After installing",
      title: "Choose a connection in the welcome window",
      body: "Add or change a connection in Settings → Model. Getting Started checks off your first reply when it arrives.",
      points: [
        ["API key.", "For OpenAI, Claude, Gemini and OpenRouter, enter a key and save."],
        ["Your own server.", "Enter an OpenAI-compatible endpoint’s address and the model list is fetched."],
        ["Subscription.", "Sign in with a ChatGPT plan or a Claude subscription."],
      ],
      pic: { k: "settings-model", alt: "The Model settings with an OpenAI-compatible provider shown as connected, followed by reasoning and fallback settings" },
      start: "The steps from first launch to a first conversation are in the getting-started guide.",
    },
  },
  docs: {
    title: "Ave docs",
    lead: "Start a conversation, find a document or schedule work on the Work Board. Check how permissions and isolation apply before running commands.",
    pages: "Pages",
  },
  changelog: {
    title: "Changelog",
    lead: "Check which settings and approvals need attention before you update, then explore new features and fixes.",
  },
  notFound: {
    title: "This page doesn’t exist",
    lead: "Check the address or find the feature you need in the guide.",
    home: "Go to the home page",
  },
  ui: {
    copy: "Copy",
    copied: "Copied",
    prev: "Previous",
    next: "Next",
    faq: "Questions",
    downloadStep: "Installation and first launch for each system",
    nextSteps: "Read on",
  },
};

export function pagesCopy(locale: Locale): PagesCopy {
  return locale === "en" ? en : ko;
}
