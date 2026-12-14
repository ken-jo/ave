import type { Picture } from "./content";
import type { Locale } from "./i18n";

/**
 * Home page and site-wide copy. Every product claim is taken from the app's
 * guide (lib/docs.ts), the feature pages, the marketplace catalog snapshot, or
 * what the captures show; the main line, the hello line and AWE are
 * positioning. The hero's built workspace replays the captures' trail-notes
 * scenario; its UI labels are the app's own English strings (src/i18n).
 *
 * Ave is Latin for hello (avē).
 */

/** A chat message; text between backticks is shown as code. */
export type Said = string;

export interface HelloDemo {
  /** What the built workspace shows, for assistive technology (it is one picture). */
  label: string;
  /** The opening greeting and Ave's answer. */
  hello: Said;
  answer: Said;
  /** The task the person types. */
  ask: Said;
  /** Ave's closing report. */
  done: Said;
}

/**
 * One of the five sections under the hero: a headline, one or two sentences,
 * and its visual: a real capture, or "files" for the built Files tab (no
 * capture of it exists yet).
 */
export interface Section {
  id: "web" | "terminal" | "files" | "models" | "connect";
  title: string;
  body: string;
  pic: Picture | "files";
}

export interface HomeCopy {
  meta: { title: string; description: string };
  hero: { title: string; sub: string; download: string; docs: string; note: string; demo: HelloDemo };
  sections: Section[];
  /** Section 5's names, from the catalog snapshot through pkg(): connectors, then plugins. */
  connectors: { mcp: string[]; plugins: string[]; label: string };
  close: { before: string; hello: string; after: string; cta: string };
  footer: { tagline: string; copy: string; menu: string; skip: string };
}

/** Catalog packages section 5 names; pkg() fails the build for one the snapshot lacks. */
const CONNECTORS = ["google-workspace-mcp", "ms-365-mcp", "slack-mcp", "notion-hosted-mcp", "todoist-mcp"];
const PLUGINS = ["meeting", "local-indexer"];

const ko: HomeCopy = {
  meta: {
    title: "Ave — 당신의 에이전트와 모든 것을 탐색하세요",
    description:
      "웹에서 찾은 자료와 내 문서로 초안을 만들고, 작업 보드에서 반복할 일을 예약하세요. 승인 카드에서 실행 위치와 허용 범위를 확인할 수 있습니다.",
  },
  hero: {
    title: "Ave — 당신의 에이전트와 모든 것을 탐색하세요.",
    sub: "Ave는 라틴어로 ‘안녕하세요’라는 뜻입니다. 모델을 연결하고 첫인사를 건네 보세요.",
    download: "Ave 내려받기",
    docs: "문서 읽기",
    note: "Apple Silicon Mac, Windows 10 이상(x64), x86_64 Linux.",
    demo: {
      label:
        "Ave 작업 화면을 다시 그린 장면. 인사를 나눈 뒤 에이전트가 트레일 목록을 확인하고 JSON 내보내기를 추가합니다. 이어서 테스트를 실행해 6개가 모두 통과합니다.",
      hello: "hello",
      answer: "hello. trail-notes에서 무엇을 할까요?",
      ask: "트레일 목록을 확인하고 `--json` 내보내기를 넣은 다음 테스트를 돌려 줘.",
      done: "완료했습니다. `trail-notes export --json`이 트레일을 JSON으로 출력합니다. 테스트: `npm test` 6개 중 6개 통과.",
    },
  },
  sections: [
    {
      id: "web",
      title: "자료를 찾는 동안에도 내 탭은 그대로",
      body: "에이전트가 새 페이지를 열어도 보고 있던 탭은 그대로입니다. 직접 페이지를 조작한 뒤 돌려주면 에이전트가 바뀐 화면을 다시 읽습니다.",
      pic: { k: "browser-live-nav", alt: "메인 영역의 브라우저가 Ridge Loop 상세 페이지로 이동해 있고, 옆 사이드 채팅에 browser snapshot과 browser navigate 단계, 그리고 페이지의 고도 값에 단위가 없다는 답이 보이는 화면" },
    },
    {
      id: "terminal",
      title: "명령을 어디서 실행할지 확인하세요",
      body: "Windows에서는 시작 검사를 통과한 MXC 컨테이너에서 격리 명령을 실행합니다. 내 터미널에서 실행할 때는 대화별로 승인 방식을 정하세요.",
      pic: { k: "terminal-side", alt: "터미널에 표시된 명령 블록과 마지막 출력을 첨부하는 버튼." },
    },
    {
      id: "files",
      title: "초안부터 검토까지 한 작업 공간에서",
      body: "에이전트와 함께 일하는 공간(AWE)에서 파일 탭을 열어 어떤 자료를 읽고 어떤 문서를 바꿨는지 살펴보세요. 반복할 일은 작업 보드에서 템플릿을 검토하고 승인한 버전으로 예약하세요.",
      pic: "files",
    },
    {
      id: "models",
      title: "쓰던 AI를 그대로",
      body: "API 키, 직접 운영하는 서버 또는 지원되는 구독으로 연결하세요. 모델 선택기에서 연결 상태를 보고, 공급자가 제공하는 경우 구독 사용량과 한도 갱신 시각도 확인할 수 있습니다.",
      pic: { k: "model-chooser", alt: "입력창의 모델 선택 팝오버. local-model 선택과 추론 수준 None, Low, Medium, High 슬라이더" },
    },
    {
      id: "connect",
      title: "다음 회의를 준비하세요",
      body: "마켓플레이스에서 메일과 일정을 연결하거나 회의 요약 플러그인을 설치하세요. Local Indexer로 색인한 문서에서 관련 자료를 찾아 다음 회의 안건을 준비할 수 있습니다.",
      pic: { k: "marketplace-add", alt: "마켓플레이스 탭의 추가 메뉴. 마켓플레이스 추가, Git URL이나 폴더에서 설치, MCP 서버 추가, 플러그인 만들기, 파일에서 설치" },
    },
  ],
  connectors: { mcp: CONNECTORS, plugins: PLUGINS, label: "공식 마켓플레이스의 연결과 플러그인" },
  close: {
    before: "",
    hello: "hello",
    after: "로 시작하세요. Ave와 함께.",
    cta: "Ave 내려받기",
  },
  footer: {
    tagline: "Ave는 라틴어로 hello. 당신의 에이전트와 모든 것을 탐색하는 데스크톱 앱.",
    copy: "© 2026 Ken Jo",
    menu: "메뉴",
    skip: "본문으로 건너뛰기",
  },
};

const en: HomeCopy = {
  meta: {
    title: "Ave — browse everything with your agent",
    description:
      "Draft from web sources and your documents, schedule recurring work on the Work Board and review where a command will run before approving it.",
  },
  hero: {
    title: "Ave — browse everything with your agent.",
    sub: "Ave is Latin for hello. Connect a model and say hello to your agent.",
    download: "Download Ave",
    docs: "Read the docs",
    note: "Apple Silicon Macs, Windows 10 or later (x64), x86_64 Linux.",
    demo: {
      label:
        "A recreated Ave workspace. After saying hello, the agent checks the trail list, adds JSON export and runs the tests. All six pass.",
      hello: "hello",
      answer: "hello. What should we work on in trail-notes?",
      ask: "Check the trail list, add a `--json` export, run the tests.",
      done: "Done. `trail-notes export --json` prints the trails as JSON. Tests: `npm test` passes, 6 of 6.",
    },
  },
  sections: [
    {
      id: "web",
      title: "Keep reading while your agent researches",
      body: "New pages open in the background. Take over a page at any time and your agent will read it again when you hand it back.",
      pic: { k: "browser-live-nav", alt: "The browser in the main area has moved to the Ridge Loop detail page; the side chat beside it shows the browser snapshot and browser navigate steps and reports that the page’s elevation has no unit" },
    },
    {
      id: "terminal",
      title: "See where a command will run",
      body: "On Windows, isolated commands run in MXC containers after a startup check. For commands in your own terminal, choose how Ave asks in each conversation.",
      pic: { k: "terminal-side", alt: "Terminal command blocks with a button to attach the latest output." },
    },
    {
      id: "files",
      title: "From source files to a reviewed draft",
      body: "In your agentic work environment (AWE), open Files to check what your agent read and changed. For recurring work, review a template on the Work Board and schedule the version you approve.",
      pic: "files",
    },
    {
      id: "models",
      title: "Bring the AI you already use",
      body: "Connect with an API key, your own server or a supported subscription. Check connection status in the model picker and see usage and reset times when your provider reports them.",
      pic: { k: "model-chooser", alt: "The composer’s model chooser with local-model selected and a reasoning slider from None to High" },
    },
    {
      id: "connect",
      title: "Prepare for your next meeting",
      body: "Use Marketplace to connect mail and calendars or add meeting summaries. Ask Local Indexer to find related material in your indexed documents for the agenda.",
      pic: { k: "marketplace-add", alt: "The Marketplace tab’s Add menu: Add marketplace, Install from Git URL or folder, Add MCP server, Create a plugin, Install from file" },
    },
  ],
  connectors: { mcp: CONNECTORS, plugins: PLUGINS, label: "Connectors and plugins in the official marketplace" },
  close: {
    before: "Start with ",
    hello: "hello",
    after: ". Start with Ave.",
    cta: "Download Ave",
  },
  footer: {
    tagline: "Ave is Latin for hello. A desktop app to browse everything with your agent.",
    copy: "© 2026 Ken Jo",
    menu: "Menu",
    skip: "Skip to content",
  },
};

export function homeCopy(locale: Locale): HomeCopy {
  return locale === "en" ? en : ko;
}
