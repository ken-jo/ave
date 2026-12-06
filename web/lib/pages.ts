import type { Picture } from "./content";
import type { Locale } from "./i18n";

/** Copy for the download, docs index, changelog and not-found pages, and shared UI words. */

export interface PagesCopy {
  download: {
    title: string;
    lead: string;
    pending: string;
    get: string;
    setup: string;
    after: { eyebrow: string; title: string; body: string; points: [string, string][]; pic: Picture; start: string };
  };
  docs: { title: string; lead: string; pages: string };
  changelog: { title: string; lead: string; versions: string };
  notFound: { title: string; lead: string; home: string };
  ui: {
    copy: string;
    copied: string;
    prev: string;
    next: string;
    faq: string;
    nextSteps: string;
  };
}

const ko: PagesCopy = {
  download: {
    title: "Ave 내려받기",
    lead: "Ave 설치와 첫 실행 방법을 확인하세요.",
    pending: "다운로드할 수 없음",
    get: "설치 파일 받기",
    setup: "설치 단계",
    after: {
      eyebrow: "설치한 다음",
      title: "모델을 하나 연결하면 시작할 수 있습니다",
      body: "설정 → 모델에서 제공자를 추가하고 저장한 다음 모델을 선택해 대화를 시작하세요.",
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
    lead: "설치부터 모델 연결, 작업 화면, 권한, 플러그인, 마켓플레이스, 루틴, 데이터까지. 앱에 보이는 이름 그대로 설명합니다.",
    pages: "문서 목록",
  },
  changelog: {
    title: "변경 기록",
    lead: "버전별 변경 사항을 최신순으로 볼 수 있습니다.",
    versions: "버전",
  },
  notFound: {
    title: "찾는 페이지가 없습니다",
    lead: "주소가 바뀌었거나 없는 페이지입니다. 아래에서 다시 시작하세요.",
    home: "홈으로",
  },
  ui: {
    copy: "복사",
    copied: "복사됨",
    prev: "이전",
    next: "다음",
    faq: "자주 묻는 질문",
    nextSteps: "다음으로",
  },
};

const en: PagesCopy = {
  download: {
    title: "Download Ave",
    lead: "Install Ave and open it for the first time.",
    pending: "Download unavailable",
    get: "Get the installer",
    setup: "Setup steps",
    after: {
      eyebrow: "After installing",
      title: "Connect one model and you can start",
      body: "In Settings → Model, add and save a provider, then choose a model to start chatting.",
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
    lead: "From installing and connecting a model to the workbench, permissions, plugins, marketplaces, routines and data, named the way the app names them.",
    pages: "Pages",
  },
  changelog: {
    title: "Changelog",
    lead: "Changes by version, newest first.",
    versions: "Versions",
  },
  notFound: {
    title: "This page doesn’t exist",
    lead: "The address may have changed, or the page was never here. Start again from one of these.",
    home: "Go to the home page",
  },
  ui: {
    copy: "Copy",
    copied: "Copied",
    prev: "Previous",
    next: "Next",
    faq: "Questions",
    nextSteps: "Next",
  },
};

export function pagesCopy(locale: Locale): PagesCopy {
  return locale === "en" ? en : ko;
}
