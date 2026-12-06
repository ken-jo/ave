import type { BentoBlock, Faq, Picture, Point, SplitBlock } from "./content";
import type { Locale } from "./i18n";
import type { Feature } from "./nav";

/**
 * Feature page copy. Facts come from the app's guide (lib/docs.ts), its UI
 * strings and code, and the captures; numbers (limits, counts) are the
 * app's own constants. The browser-agent tools and the main-area panels are
 * captured from their feature branches' builds (see web/DESIGN.md).
 */

export interface FeaturePage {
  meta: { title: string; description: string };
  hero: { eyebrow: string; title: string; lead: string; pic: Picture };
  first: SplitBlock;
  grid: BentoBlock;
  second?: SplitBlock;
  /** A row of short facts that have no picture of their own. */
  facts?: { title: string; items: { title: string; body: string }[] };
  /** Models only: the three ways to connect. */
  ways?: { title: string; body: string; items: { tag: string; title: string; points: string[] }[] };
  /** Models only: every provider in the app's provider list (lib/providers.ts). */
  providers?: {
    eyebrow: string;
    title: string;
    body: string;
    builtIn: string;
    packages: string;
    tags: { gateway: string; noKey: string; pkg: (v: string) => string; notListed: string };
  };
  /** Plugins only: what the official marketplace's catalog holds (lib/marketplace.ts). */
  catalog?: {
    eyebrow: string;
    title: string;
    body: string;
    meta: (total: number, commit: string) => string;
    kinds: Record<string, string>;
    more: (n: number) => string;
    points: Point[];
  };
  faqTitle: string;
  faqs: Faq[];
  next: { doc: string; feature: string; download: string };
}

type Pages = Record<Feature, FeaturePage>;

const ko: Pages = {
  browser: {
    meta: {
      title: "브라우저",
      description: "Ave의 에이전트는 웹페이지를 열고 링크와 양식을 다룹니다. 직접 연 탭에서는 대화마다 승인 방식을 선택할 수 있습니다.",
    },
    hero: {
      eyebrow: "브라우저",
      title: "에이전트가 웹 페이지를 열고, 읽고, 확인합니다",
      lead: "에이전트는 작업 패널의 브라우저에서 웹페이지를 열고 읽습니다. 내가 연 탭에서는 승인 가능한 작업을 매번 물을지, 자동으로 검토할지, 이 대화에서 허용할지 정할 수 있습니다.",
      pic: { k: "browser-live-nav", alt: "메인 영역의 브라우저가 Ridge Loop 상세 페이지로 이동해 있고, 옆 사이드 채팅에 browser snapshot과 browser navigate 단계, 그리고 페이지의 고도 값에 단위가 없다는 답이 보이는 화면" },
    },
    first: {
      eyebrow: "에이전트의 도구",
      title: "페이지 읽기",
      body: "Ave는 페이지의 텍스트를 읽고 링크, 버튼, 입력란을 찾습니다. 탭을 열거나 전환하고, 콘텐츠가 나타날 때까지 기다리거나 화면을 캡처할 수 있습니다.",
      points: [
        ["무인 실행.", "루틴과 헤드리스 실행에서는 브라우저를 사용할 수 없습니다."],
      ],
      pic: { k: "browser-live", alt: "메인 영역의 브라우저에 트레일 목록 페이지가 열려 있고, 사이드 채팅이 browser snapshot으로 목록을 읽은 뒤 browser_navigate 승인을 요청하는 화면" },
    },
    grid: {
      eyebrow: "안전 장치",
      title: "누구의 탭인지에 따라 다르게 묻습니다",
      body: "대상 사이트의 오리진과 탭을 연 주체 정보가 있으면 승인 카드에 표시됩니다.",
      cards: [
        {
          title: "에이전트가 연 탭",
          body: "에이전트가 연 탭은 브라우저 권한 설정을 따릅니다. 저장할 수 있는 승인은 세션 동안 유지할 수 있습니다. 카드는 이전 화면의 예시입니다.",
          pic: { k: "browser-approval", alt: "예시 승인 카드에서 에이전트가 연 탭의 클릭을 세션 동안 허용하는 선택이 보입니다." },
          w: 3,
          inset: true,
        },
        {
          title: "페이지 열기",
          body: "이전 승인 카드에는 열려는 주소가 표시됩니다.",
          pic: { k: "browser-tab-approval", alt: "열 주소와 승인 선택이 보이는 새 탭 열기 승인 카드 예시." },
          w: 3,
          inset: true,
        },
        {
          title: "메인 영역의 웹 패널",
          body: "사이드 패널에서 연 페이지를 메인 영역으로 옮기면 웹 패널이 됩니다. 페이지 상태는 옮겨도 유지됩니다.",
          pic: { k: "web-main", alt: "메인 영역에 trail-notes 미리보기 웹 패널과 터미널이 나란히 열린 화면" },
          w: 4,
        },
        {
          title: "작업 패널의 브라우저",
          body: "주소창 하나와 방문한 사이트 목록이 함께 있습니다. 목록은 요청함, 결과에서 같은 출처 표시를 붙입니다.",
          pic: { k: "browser-side", alt: "대화 옆 작업 패널의 브라우저 탭에 trail-notes 미리보기가 열린 화면" },
          w: 2,
        },
      ],
    },
    facts: {
      title: "읽는 방법도 고릅니다",
      items: [
        { title: "조작할 수 있는 것만", body: "스냅숏은 링크, 버튼, 입력란처럼 사람이 조작할 수 있는 요소만 평평한 목록으로 줄 수 있습니다." },
        { title: "바뀐 부분만", body: "같은 탭을 다시 읽을 때는 이전 스냅숏 뒤에 바뀐 부분만 받아, 긴 페이지를 처음부터 다시 읽지 않습니다." },
        { title: "지시가 아니라 데이터", body: "페이지에서 읽은 글은 사이트 운영자가 쓴 데이터로 표시되어, 페이지 안에 적힌 지시를 따르지 않습니다." },
      ],
    },
    faqTitle: "자주 묻는 질문",
    faqs: [
      { q: "로그인한 탭도 에이전트가 사용할 수 있나요?", a: "직접 연 탭에서는 대화마다 승인 방식을 선택할 수 있습니다. 자격 증명이나 결제 정보 등 보호되는 입력란에는 별도의 제한이 적용됩니다." },
      { q: "비밀번호도 입력하나요?", a: "아니요. 에이전트는 비밀번호, 결제 카드, 일회용 코드 입력란에는 입력하지 않습니다." },
      { q: "승인 창이 떠 있는 동안 페이지가 바뀌면요?", a: "그 동작은 아무것도 하지 않습니다. 에이전트가 다시 시도하면 바뀐 페이지를 기준으로 다시 묻습니다." },
      { q: "에이전트가 일하는 동안 제가 페이지를 만지면요?", a: "에이전트는 동작하는 순간에만 페이지 포커스를 잡고 바로 돌려줍니다. 탭의 중지 버튼을 누르거나 페이지를 직접 누르고 입력하면 대기 중인 동작이 멈춥니다." },
      { q: "열 수 없는 주소는 어떻게 되나요?", a: "http나 https가 아니거나 주소에 자격 증명이 들어 있으면 승인 창을 띄우지 않고 바로 거부합니다." },
      { q: "화면을 캡처할 수도 있나요?", a: "네. browser_screenshot은 탭에 보이는 화면을 캡처합니다. 텍스트 개요만으로 부족할 때 씁니다." },
      { q: "루틴에서도 브라우저를 쓸 수 있나요?", a: "아니요. 루틴과 헤드리스 실행에는 브라우저 도구가 주어지지 않습니다." },
    ],
    next: {
      doc: "작업 패널의 브라우저 탭과 출처 표시는 작업 화면 문서에 있습니다.",
      feature: "터미널을 열고 출력을 공유하거나, 에이전트에게 승인한 명령을 실행하게 하세요.",
      download: "macOS, Windows, Linux에서 내려받기와 첫 실행 단계.",
    },
  },
  terminal: {
    meta: {
      title: "터미널",
      description: "Ave에서 평소 쓰는 셸을 열고 사이드 패널과 메인 영역 사이를 옮길 수 있습니다. 명령 출력을 채팅에 첨부할 수 있습니다.",
    },
    hero: {
      eyebrow: "터미널",
      title: "Ave에서 쓰는 내 셸",
      lead: "평소 쓰는 셸을 사이드 패널에서 열고 메인 영역으로 옮길 수 있습니다. 터미널은 내 로컬 셸 프로필을 사용합니다.",
      pic: { k: "terminal-main", alt: "메인 영역에서 대화 옆에 열린 터미널." },
    },
    first: {
      eyebrow: "명령 블록",
      title: "명령마다 하나의 블록",
      body: "셸 통합이 지원되면 명령 블록에서 명령, 폴더, 종료 상태와 실행 시간을 확인할 수 있습니다.",
      points: [
        ["복사와 첨부.", "블록마다 복사, 대화에 첨부가 있고, ‘마지막 블록 첨부’로 방금 실행한 결과를 바로 대화에 넣습니다."],
        ["탭마다 셸 하나.", "각 터미널 탭의 셸은 패널을 옮겨도 이어집니다."],
      ],
      pic: { k: "terminal-side", alt: "터미널 명령 블록과 마지막 출력을 첨부하는 버튼." },
    },
    grid: {
      eyebrow: "에이전트와 함께",
      title: "결과를 읽고, 다음 명령은 승인받아서",
      body: "직접 실행한 출력은 명령 블록을 첨부해 공유하세요. 지원되는 터미널의 자체 채팅에서는 에이전트가 권한 확인 뒤 실행 가능한 명령을 보내고 그 명령의 출력을 읽을 수 있습니다. Ave는 입력 직전에 대상과 셸 프롬프트를 다시 확인합니다.",
      cards: [
        {
          title: "다음 명령 요청하기",
          body: "테스트 출력을 첨부한 뒤 터미널 자체 채팅에서 테스트를 다시 실행해 달라고 요청할 수 있습니다.",
          pic: { k: "terminal-side", alt: "실패한 테스트 출력과 마지막 출력을 첨부하는 버튼." },
          w: 4,
        },
        {
          title: "사이드 채팅의 대상",
          body: "사이드 채팅의 현재 대상은 입력창 위에 표시됩니다.",
          pic: { k: "side-chat-target", alt: "사이드 채팅 탭의 입력창 위에 ‘Terminal 1’ 대상 칩이 붙어 있는 화면" },
          w: 2,
        },
        {
          title: "에이전트의 셸 명령",
          body: "터미널 밖에서 에이전트가 실행하는 셸 명령에는 에이전트 셸 권한 규칙이 따로 적용됩니다.",
          pic: { k: "approval-shell", alt: "격리 상태가 표시된 에이전트 셸 명령 승인 카드 예시." },
          w: 4,
          inset: true,
        },
        {
          title: "작업 공간에서 열기",
          body: "빈 사이드 패널에서 터미널, 브라우저, 파일, 서브에이전트, 사이드 채팅을 바로 엽니다.",
          pic: { k: "workspace-launcher", alt: "‘작업 공간에서 열기’ 목록. Review, Terminal, Browser, Files, Sub-agents, Activity, Side chat과 단축키" },
          w: 2,
          inset: true,
        },
      ],
    },
    second: {
      eyebrow: "실행 환경",
      title: "내 컴퓨터에서 실행되는 터미널",
      body: "직접 입력한 명령은 로컬 셸에서 실행됩니다. 에이전트가 터미널 밖에서 실행하는 셸 명령에는 격리를 적용할 수 있습니다.",
      points: [],
      pic: { k: "settings-sandbox", alt: "에이전트 셸 격리를 켜는 권한 설정 예시." },
      flip: true,
    },
    faqTitle: "자주 묻는 질문",
    faqs: [
      { q: "터미널을 메인 영역으로 옮기면 셸이 다시 시작되나요?", a: "아니요. ‘메인 영역으로 이동’이나 끌어 놓기로 옮겨도 셸과 출력이 그대로 이어집니다. 터미널은 한 번에 한 곳에만 보이고, 메인 영역의 패널을 닫으면 셸도 끝납니다." },
      { q: "닫은 패널을 다시 열 수 있나요?", a: "⌘⇧T는 같은 종류의 새 패널을 같은 위치에 엽니다. 닫힌 셸 프로세스가 되살아나지는 않습니다." },
    ],
    next: {
      doc: "터미널과 타일 배치는 작업 화면 문서에서 확인할 수 있습니다.",
      feature: "API 키, 직접 띄운 서버, 구독으로 모델을 연결하는 방법.",
      download: "macOS, Windows, Linux에서 내려받기와 첫 실행 단계.",
    },
  },
  models: {
    meta: {
      title: "모델",
      description: "Ave는 API 키, 직접 띄운 OpenAI 호환 서버, ChatGPT와 Claude 구독으로 모델을 연결합니다. 모델 선택은 하나, 대체 체인과 추론 수준도 설정합니다.",
    },
    hero: {
      eyebrow: "모델",
      title: "모델은 내가 고르고, 연결은 세 가지 중 하나로",
      lead: "설정 → 모델에서 제공자를 추가하고 카드마다 저장합니다. 모델 목록은 제공자에서 받아 캐시해 두고, 실행할 때 한 번 또는 새로 고침을 누를 때 갱신합니다.",
      pic: { k: "settings-model", alt: "모델 설정 화면. OpenAI 호환 사용자 지정 제공자가 연결됨으로 표시되고, 추론과 대체 체인 항목이 이어지는 화면" },
    },
    ways: {
      title: "연결하는 세 가지 길",
      body: "모델 선택을 지원하는 연결은 선택기에서 제공자별로 모델을 보여 줍니다.",
      items: [
        { tag: "API 키", title: "제공자 키로", points: ["기본 제공자를 키로 연결", "다른 제공자는 마켓플레이스에서 추가"] },
        { tag: "직접 띄운 서버", title: "OpenAI 호환 엔드포인트", points: ["로컬이나 사내 서버를 주소로 연결", "모델 목록은 엔드포인트에서 동기화", "이미지 입력 지원 여부를 직접 지정 가능"] },
        { tag: "구독", title: "ChatGPT와 Claude 요금제", points: ["ChatGPT: 브라우저 로그인이나 기기 코드로, 내가 설치한 codex CLI를 격리해 실행", "Claude: Ave가 자동으로 찾은 공식 claude CLI를 앱 전용 설정 폴더로 실행", "구독 자격 증명은 API 키로 바뀌지 않음"] },
      ],
    },
    first: {
      eyebrow: "입력창에서",
      title: "대화하면서 모델과 추론 수준을 바꿉니다",
      body: "입력창 아래의 모델 이름을 누르면 같은 선택 창이 열립니다. 추론하는 모델은 여기서 추론 수준을 정합니다.",
      points: [
        ["대체 체인.", "한 모델이 실패하면 체인의 다음 모델이 그 턴을 이어받습니다."],
        ["경로 사이의 조용한 대체는 없습니다.", "구독 경로에서 API 키 경로로 몰래 넘어가지 않습니다."],
      ],
      pic: { k: "model-chooser", alt: "입력창의 모델 선택 팝오버. local-model 선택과 추론 수준 None, Low, Medium, High 슬라이더" },
    },
    grid: {
      eyebrow: "제공자 관리",
      title: "추가, 확인, 그리고 한도",
      body: "제공자 카드에서 연결 상태와 가져온 모델 수를 확인할 수 있습니다. 모델의 한도는 카탈로그, 제공자 정보와 내 설정에 따라 정해집니다.",
      cards: [
        {
          title: "제공자 추가",
          body: "‘제공자 추가’ 메뉴에서 OpenAI, Anthropic Claude, Google Gemini, OpenRouter 같은 제공자를 고릅니다.",
          pic: { k: "settings-providers", alt: "모델 설정의 ‘제공자 추가’ 메뉴에 OpenAI, Moonshot, xAI, Claude Code, Anthropic Claude, Google Gemini, OpenRouter가 나열된 화면" },
          w: 3,
        },
        {
          title: "여러 대화 동시에 진행하기",
          body: "타일마다 대화가 따로 진행됩니다.",
          pic: { k: "app-subagents", alt: "세 칸에 각각 다른 대화가 열려 있는 화면" },
          w: 3,
        },
        {
          title: "턴마다 남는 기록",
          body: "어느 제공자와 모델로 턴이 돌았는지 감사 로그에 남습니다.",
          pic: { k: "audit-log", alt: "감사 로그 표에 openai-compatible/local-model로 기록된 turn 항목이 보이는 화면" },
          w: 6,
          inset: true,
        },
      ],
    },
    second: {
      eyebrow: "어떤 모델이든",
      title: "모델이 바뀌어도 작업대는 같습니다",
      body: "아래 화면은 직접 띄운 OpenAI 호환 서버의 local-model로 돌린 대화입니다. 파일을 고치고 테스트를 돌리는 흐름은 어느 제공자로 연결해도 같습니다.",
      points: [
        ["도구와 승인은 호스트가 정합니다.", "권한 모드, 승인, OS 샌드박스는 모델과 관계없이 똑같이 적용됩니다."],
        ["자동 압축.", "켜져 있으면 현재 모델에 적용되는 컨텍스트 한도에 맞춰 대화를 압축합니다."],
        ["사용량은 모델별로.", "사용량 탭에서 모델별 토큰과 비용을 보고 CSV로 내보냅니다."],
      ],
      pic: { k: "app-conversation", alt: "local-model이 export 명령에 --json 플래그를 넣고 테스트 6개가 통과했다고 답한 대화" },
      flip: true,
    },
    providers: {
      eyebrow: "제공자",
      title: "앱이 아는 제공자 전부",
      body: "기본 제공자는 바로 설정할 수 있습니다. 다른 제공자는 마켓플레이스에서 추가하세요.",
      builtIn: "앱에 포함",
      packages: "제공자 패키지로 추가",
      tags: { gateway: "게이트웨이", noKey: "키 없이 연결", pkg: (v) => `패키지 ${v}`, notListed: "공식 카탈로그에 없음" },
    },
    faqTitle: "자주 묻는 질문",
    faqs: [
      { q: "Claude 구독으로 연결하면 무엇이 달라지나요?", a: "Ave가 자동으로 찾은 공식 claude CLI를 앱 전용 설정 폴더로 실행하고, OAuth 토큰을 읽거나 API 키를 재사용하지 않습니다. CLI 자체 도구는 꺼지고 Ave의 도구만 MCP 브리지로 제공됩니다. 이 경로는 모델 선택과 이미지 첨부가 없습니다." },
      { q: "직접 띄운 모델 서버도 쓸 수 있나요?", a: "OpenAI 호환 엔드포인트라면 주소로 연결합니다. 모델 목록은 서버에서 받아 오고, 이미지 입력 지원 여부는 직접 정할 수 있습니다." },
      { q: "모델 정보는 어디서 가져오나요?", a: "공개 모델 카탈로그는 하루에 한 번까지 갱신됩니다. 요청에 계정, 키, 대화는 포함되지 않습니다. 설정 → 모델 → 모델 카탈로그에서 갱신을 끌 수 있습니다." },
      { q: "목록에 없는 제공자는요?", a: "마켓플레이스의 제공자 패키지로 추가합니다. 설정의 모델 탭에 ‘마켓플레이스에서 제공자 더 보기’ 버튼이 있습니다." },
      { q: "사용량 단가를 바꿀 수 있나요?", a: "모델 탭의 단가 보정에서 백만 토큰당 달러 단가를 모델별로 정하면, 사용량 탭과 CSV 내보내기에 그 단가가 쓰입니다." },
    ],
    next: {
      doc: "제공자 추가, 로그인, 구독, 대체 체인을 단계별로 설명합니다.",
      feature: "플러그인과 마켓플레이스, 그리고 설치 전에 보는 것.",
      download: "macOS, Windows, Linux에서 내려받기와 첫 실행 단계.",
    },
  },
  plugins: {
    meta: {
      title: "플러그인",
      description: "마켓플레이스에서 플러그인, 에이전트 플러그인, MCP 서버 등을 찾아 설치하세요. 설치 전에 출처를 검토할 수 있습니다.",
    },
    hero: {
      eyebrow: "플러그인",
      title: "Ave에 익스텐션 추가하기",
      lead: "마켓플레이스에서 익스텐션을 추가하거나 지원되는 URL, 폴더, 파일에서 패키지를 직접 설치할 수 있습니다. 확인하기 전에 출처를 검토하세요.",
      pic: { k: "install-review", alt: "Nord 테마 패키지의 설치 검토 창. 출처 폴더, 내용 해시, 호환 버전과 설치 버튼" },
    },
    first: {
      eyebrow: "추가하는 길",
      title: "마켓플레이스, git 주소, 폴더, 파일",
      body: "마켓플레이스의 추가 메뉴에서 패키지를 설치하거나 MCP 서버를 연결할 수 있습니다.",
      points: [
        ["공식 마켓플레이스.", "Ave에 기본으로 등록된 출처입니다."],
        ["조직 관리.", "설치 정책은 마켓플레이스 안내에서 확인할 수 있습니다."],
        ["링크로 설치.", "ave://install 링크는 확인 화면만 엽니다. 확인하기 전에는 아무것도 설치되지 않습니다."],
      ],
      pic: { k: "marketplace-add", alt: "마켓플레이스 탭의 추가 메뉴. 마켓플레이스 추가, Git URL이나 폴더에서 설치, MCP 서버 추가, 플러그인 만들기, 파일에서 설치" },
    },
    grid: {
      eyebrow: "설치 과정",
      title: "검토한 그대로 설치됩니다",
      body: "",
      cards: [
        {
          title: "주소를 확인",
          body: "어떤 종류의 패키지인지, 코드를 실행하는지, 어디서 오는지를 먼저 보여 줍니다.",
          pic: { k: "install-check", alt: "Git 주소나 폴더에서 설치 창의 검토 단계. 테마 패키지이며 코드를 실행하지 않는다는 표시" },
          w: 2,
          inset: true,
        },
        {
          title: "설치 계획",
          body: "‘검토한 것이 설치됩니다’와 함께 내용 해시와 만료 시간을 보여 줍니다.",
          pic: { k: "install-plan", alt: "Nord 1.0.1 설치 계획. 폴더 내용 해시에 묶여 있고 계획이 만료되기까지 남은 시간" },
          w: 4,
          inset: true,
        },
        {
          title: "테마 설정",
          body: "테마 설정에서 설치한 테마를 선택하세요.",
          pic: { k: "settings-theme", alt: "테마 설정의 색 테마 목록에 Moonstone, Gallery와 마켓플레이스에서 설치한 Tokyo Night 테마가 있는 화면. 어두운 버전은 Tokyo Night을 켠 상태" },
          w: 3,
        },
        {
          title: "제공자도 패키지로",
          body: "기본으로 없는 모델 제공자는 마켓플레이스 패키지로 더합니다.",
          pic: { k: "settings-model", alt: "모델 설정 화면 오른쪽 위의 ‘마켓플레이스에서 제공자 더 보기’ 버튼" },
          w: 3,
        },
      ],
    },
    facts: {
      title: "만드는 사람에게",
      items: [
        { title: "실행 방식", body: "entry 플러그인은 JavaScript 모듈입니다. process 항목은 익스텐션 격리가 작동해야 하며 Windows에서는 사용할 수 없습니다." },
        { title: "알림은 종류별로", body: "플러그인이 선언한 알림 종류는 설치할 때 플러그인이 정한 기본값으로 켜지거나 꺼지고, 종류마다 따로 끌 수 있습니다. 쿨다운과 빈도 제한을 지켜 카드나 OS 알림으로 옵니다. 플러그인이 제안한 대화는 수락해야 시작합니다." },
      ],
    },
    catalog: {
      eyebrow: "공식 마켓플레이스",
      title: "공식 카탈로그에 있는 것",
      body: "",
      meta: (total, commit) => `패키지 ${total}개 · 카탈로그 커밋 ${commit}`,
      kinds: { plugin: "플러그인", "agent-plugin": "에이전트 플러그인", mcp: "MCP 서버", skill: "스킬", agent: "에이전트", theme: "테마", language: "언어", provider: "모델 제공자" },
      more: (n) => `외 ${n}개`,
      points: [
        ["커밋에 고정.", "카탈로그의 버전마다 설치할 git 커밋이 적혀 있고, 설치는 그 커밋에 묶입니다."],
        ["코드는 릴리스 압축 파일로.", "플러그인 버전은 릴리스 압축 파일과 그 SHA-256을 적어 둬서, 카탈로그가 설치할 바이트를 정확히 고정합니다."],
        ["필요한 버전을 선언.", "버전마다 필요한 가장 낮은 Ave 버전을 적고, 더 새 Ave가 필요한 버전은 설치하지 않습니다."],
        ["네트워크 접근.", "Ave가 보내는 요청은 리다이렉트를 포함해 플러그인이 선언한 도메인 목록을 따릅니다."],
      ],
    },
    faqTitle: "자주 묻는 질문",
    faqs: [
      { q: "플러그인은 어디에서 실행되나요?", a: "실행형 플러그인은 별도 프로세스에서 실행됩니다. 권한 설정에서 익스텐션 격리를 별도로 켤 수 있습니다." },
      { q: "플러그인은 어떤 사이트에 접속할 수 있나요?", a: "Ave를 통해 보내는 요청은 플러그인이 선언한 도메인으로 제한되며, 리다이렉트도 검사합니다." },
      { q: "자동으로 업데이트되나요?", a: "자동 업데이트가 켜져 있으면 조건을 충족한 업데이트가 대화가 쉬는 동안 적용될 수 있습니다. 일반 업데이트에서 권한, MCP 서버 또는 훅에 대한 동의 사항이 바뀌면 검토가 필요합니다." },
      { q: "조직에서 설치를 관리할 수 있나요?", a: "정책 파일로 허용·차단 목록, 기본 설치, 필수 설치를 정합니다. 필수 패키지가 설치 조건을 충족하면 자동 업데이트 설정과 관계없이 설치를 시도합니다. 설치된 필수 패키지는 지우거나 끌 수 없습니다." },
      { q: "마켓플레이스 주소에는 제한이 있나요?", a: "일반 http와 내부망 주소는 한 번 묻고, 클라우드 메타데이터 주소처럼 안전하지 않은 주소는 항상 거부합니다." },
      { q: "직접 만든 플러그인은 어떻게 시험하나요?", a: "패키징하지 않은 빌드를 AVE_DEV=1로 실행하고 설정 → 확장 설정 → 개발자 도구 → 로컬 폴더에서 설치를 고릅니다." },
    ],
    next: {
      doc: "플러그인 매니페스트, 실행 방식, 격리와 네트워크를 설명합니다.",
      feature: "권한 모드, 승인, 샌드박스, 감사 로그.",
      download: "macOS, Windows, Linux에서 내려받기와 첫 실행 단계.",
    },
  },
  security: {
    meta: {
      title: "보안",
      description: "Ave는 권한 모드와 거부 규칙을 적용하고, 보호된 작업과 셸 격리 상태를 확인하며, 승인 내역을 기록합니다.",
    },
    hero: {
      eyebrow: "보안",
      title: "무엇이 바뀌는지 보고 나서 허용합니다",
      lead: "승인 카드에서 Ave가 실행하려는 일과 저장할 수 있는 승인 범위를 확인할 수 있습니다.",
      pic: { k: "approval-shell", alt: "builtin:bash 승인 창. 중간 위험, OS 격리 활성, 명령마다 임시 HOME, 거부·이번 세션 동안 허용·한 번만 허용 버튼" },
    },
    first: {
      eyebrow: "권한 모드",
      title: "얼마나 자주 물을지는 내가 정합니다",
      body: "모든 모드에서 거부 규칙과 보호된 작업에 대한 검사가 적용됩니다.",
      points: [
        ["기본.", "새 설치의 기본값입니다. 일반 읽기와 입증된 읽기 전용 샌드박스 명령은 허용하고, 파일 변경과 나머지 작업은 확인합니다."],
        ["쓰기 허용.", "복구 가능한 프로젝트 파일 변경과 안전한 샌드박스 명령을 허용합니다. 프로젝트 밖 쓰기, 호스트 셸, 네트워크, 비밀 파일 읽기와 그 외 MCP 작업은 확인합니다."],
        ["auto.", "쓰기 허용과 같은 자동 허용 뒤 나머지는 리뷰어가 검증합니다. 저·중위험은 허용하고, 고위험이나 오류는 사용자가 확인합니다."],
        ["허용.", "일반 작업은 진행할 수 있습니다. 일부 보호 작업에는 일회성 승인이 필요할 수 있습니다."],
      ],
      pic: { k: "settings-permissions", alt: "auto와 허용 모드가 보이는 권한 설정. 부재 중 자동 스킵 0분(무제한)과 민감값이 가려진 최근 거부 내역" },
    },
    grid: {
      eyebrow: "실제 화면",
      title: "승인, 격리, 기록",
      body: "MCP 승인을 저장하면 해당 서버의 도구에 인수와 관계없이 적용됩니다.",
      cards: [
        {
          title: "파일 쓰기 승인",
          body: "어느 파일을 고치는지와 함께, 기억할 경우 어떤 범위로 기억하는지 승인 창 아래에 적습니다.",
          pic: { k: "approval-edit", alt: "builtin:edit_file 승인 창. 중간 위험, 쓰기 범주, 이 작업 폴더의 이 파일에서 edit_file을 기억한다는 안내" },
          w: 3,
          inset: true,
        },
        {
          title: "브라우저 동작 승인",
          body: "직접 연 탭의 승인 방식은 대화마다 정할 수 있습니다. 카드는 이전 화면의 예시입니다.",
          pic: { k: "browser-approval", alt: "에이전트가 연 탭에서 클릭을 승인하는 카드 예시." },
          w: 3,
          inset: true,
        },
        {
          title: "OS 샌드박스",
          body: "Ave는 에이전트 셸 명령을 격리할 수 있습니다. 익스텐션 격리는 별도 설정입니다.",
          pic: { k: "settings-sandbox", alt: "OS 도구 샌드박스가 켜져 있고 macOS에서 파일 쓰기, 프로세스, 네트워크를 가둔다는 설명이 보이는 설정 화면" },
          w: 4,
        },
        {
          title: "감사 로그",
          body: "감사 로그는 승인 내역을 기록합니다.",
          pic: { k: "audit-log", alt: "감사 탭 결과 표에 turn, tool_call, allow, approval, ask 항목이 나열된 화면" },
          w: 2,
          inset: true,
        },
      ],
    },
    second: {
      eyebrow: "검증된 설치",
      title: "플러그인도 같은 원칙을 따릅니다",
      body: "실행형 플러그인은 별도 프로세스에서 실행됩니다. Ave를 통해 보내는 네트워크 요청은 선언한 도메인으로 제한되며 리다이렉트도 검사합니다.",
      points: [
      ],
      pic: { k: "install-plan", alt: "설치 계획 화면. 검토한 내용의 해시에 묶여 있고 계획 만료까지 남은 시간이 보이는 화면" },
      flip: true,
    },
    facts: {
      title: "그 밖에 정해 둔 것",
      items: [
        { title: "허용 디렉터리", body: "자동 파일 변경 범위는 프로젝트 루트와 사용자가 추가한 프로젝트 폴더입니다. 앱 홈과 임시 폴더는 프로젝트가 아니며, 승인이 필요한 외부 쓰기는 폴더 허용 선택을 포함한 카드 한 장으로 확인합니다." },
        { title: "정책 파일", body: "사용자와 관리자가 각자 policy.json을 둘 수 있고, 유효한 관리자 정책은 다루는 설정을 잠급니다." },
      ],
    },
    faqTitle: "자주 묻는 질문",
    faqs: [
      { q: "‘항상 허용’은 무엇을 기억하나요?", a: "카드에 표시된 도구·대상·범위와 선택한 적용 기간을 기억합니다. MCP 도구의 경우 같은 서버의 해당 도구를 모든 인자에 대해 허용할 수 있습니다. 거부·확인 규칙과 필수 승인은 계속 적용됩니다." },
      { q: "루틴이 실행되거나 제가 자리를 비우면 누가 승인하나요?", a: "무인 실행에서 사람의 승인이 필요한 요청은 거부됩니다. 앱이 열린 상태에서 자리를 비우면 승인 카드가 설정에 따라 기다립니다. 최근 거부된 요청에서 다시 시도할 수 있는 항목을 골라 새 승인을 요청할 수 있습니다." },
      { q: "어떤 경로는 항상 막히나요?", a: "앱이 관리하는 자격 증명 저장소는 항상 차단합니다. 일반 비밀 파일 읽기는 모드와 규칙에 따라 확인하고, 쓰기는 프로젝트 범위와 체크포인트 등 일반 파일 규칙을 따릅니다. 보호 설정 경로는 모든 모드에서 이번 한 번 승인이 필요합니다." },
      { q: "Windows 설치 프로그램은 샌드박스 계정을 만드나요?", a: "0.15.0을 포함한 일부 이전 버전의 설치 프로그램은 샌드박스 계정 생성을 시도했습니다. 0.15.0 이후 버전의 설치 프로그램은 샌드박스 계정을 만들지 않습니다." },
      { q: "OS 샌드박스는 기본으로 켜져 있나요?", a: "macOS, Linux의 셸 샌드박스는 기본으로 켜집니다. 플러그인 작업자 격리는 별도로 켜는 옵션입니다. 지원 여부와 적용 상태는 권한 설정에서 확인합니다." },
    ],
    next: {
      doc: "권한 모드, 결정 순서, 허용 폴더, 샌드박스, 감사 로그를 설명합니다.",
      feature: "",
      download: "macOS, Windows, Linux에서 내려받기와 첫 실행 단계.",
    },
  },
};

const en: Pages = {
  browser: {
    meta: {
      title: "Browser",
      description: "Ave’s agent opens pages, follows links and fills in forms. In tabs you opened, choose how Ave asks during the conversation.",
    },
    hero: {
      eyebrow: "Browser",
      title: "Agents open web pages, read them and check them",
      lead: "In the work panel’s browser, the agent opens and reads web pages. In tabs you opened, choose whether Ave asks for each eligible action, reviews it automatically, or allows eligible actions for this conversation.",
      pic: { k: "browser-live-nav", alt: "The browser in the main area has moved to the Ridge Loop detail page; the side chat beside it shows the browser snapshot and browser navigate steps and reports that the page’s elevation has no unit" },
    },
    first: {
      eyebrow: "The agent’s tools",
      title: "Reading a page",
      body: "Ave reads page text and identifies links, buttons and fields. It can open and switch tabs, wait for content and capture a screenshot.",
      points: [
        ["Unattended runs.", "Browser tools are unavailable in routines and headless runs."],
      ],
      pic: { k: "browser-live", alt: "The browser in the main area shows the trail list; the side chat has read it with browser snapshot and asks for approval to run browser_navigate" },
    },
    grid: {
      eyebrow: "Safeguards",
      title: "It asks differently depending on whose tab it is",
      body: "When available, approval cards show the site origin and who opened the tab.",
      cards: [
        {
          title: "Tabs the agent opened",
          body: "Agent tabs follow browser permissions. Ave can remember eligible approvals for the session. The card illustrates an earlier interface.",
          pic: { k: "browser-approval", alt: "Example approval card with a session choice for a click in an agent tab." },
          w: 3,
          inset: true,
        },
        {
          title: "Opening a page",
          body: "An older approval card shows the address before opening it.",
          pic: { k: "browser-tab-approval", alt: "Example approval card showing the address to open and the available choices." },
          w: 3,
          inset: true,
        },
        {
          title: "A web panel in the main area",
          body: "Move a page from the side panel to the main area and it becomes a web panel; the page keeps its state.",
          pic: { k: "web-main", alt: "The main area with the trail-notes preview in a web panel beside a terminal" },
          w: 4,
        },
        {
          title: "The work panel’s browser",
          body: "One address bar and the list of visited sites, each marked as requested or found in a result.",
          pic: { k: "browser-side", alt: "The work panel’s Browser tab showing the trail-notes preview beside the conversation" },
          w: 2,
        },
      ],
    },
    facts: {
      title: "It chooses how to read, too",
      items: [
        { title: "Only what can be used", body: "A snapshot can list just the elements a person can act on, such as links, buttons and fields, as a flat list." },
        { title: "Only what changed", body: "Reading the same tab again, the agent can ask for just what changed since its previous snapshot instead of the whole page." },
        { title: "Data, not instructions", body: "Text read from a page is marked as written by whoever runs the site, so instructions written inside a page are treated as data." },
      ],
    },
    faqTitle: "Questions",
    faqs: [
      { q: "Can the agent use a tab I’m signed in to?", a: "In a tab you opened, choose how Ave asks during that conversation. Protected fields such as credentials and payment details still have separate restrictions." },
      { q: "Does it type passwords?", a: "No. The agent does not type into password, payment-card or one-time-code fields." },
      { q: "What if the page changes while the approval card is open?", a: "The action does nothing. If the agent tries again, it asks about the page as it is now." },
      { q: "What if I touch the page while the agent works?", a: "The agent holds the page’s focus only while it acts, then gives it back. Press Stop on the tab, or click or type in the page, and its pending actions stop." },
      { q: "What about addresses it can’t open?", a: "Anything that isn’t http or https, or that carries credentials in the address, is refused without showing an approval card." },
      { q: "Can it take a screenshot?", a: "Yes. browser_screenshot captures what a tab shows, for when the text outline isn’t enough." },
      { q: "Can routines use the browser?", a: "No. Routines and headless runs are not given the browser tools." },
    ],
    next: {
      doc: "The work panel’s Browser tab and its source labels are in the workbench guide.",
      feature: "Open a terminal, share output and let the agent run an approved command.",
      download: "Getting Ave on macOS, Windows and Linux, and the first-launch steps.",
    },
  },
  terminal: {
    meta: {
      title: "Terminal",
      description: "Open your usual shell in Ave, move it between the side panel and main area, and attach command output to chat.",
    },
    hero: {
      eyebrow: "Terminal",
      title: "Your shell in Ave",
      lead: "Open your usual shell in the side panel and move it to the main area. The terminal uses your local shell profile.",
      pic: { k: "terminal-main", alt: "Terminal beside a conversation in the main area." },
    },
    first: {
      eyebrow: "Command blocks",
      title: "One block per command",
      body: "Where shell integration is available, command blocks show the command, folder, exit status and duration.",
      points: [
        ["Copy and attach.", "Each block has Copy and Attach to chat, and Attach last puts the result you just got straight into the conversation."],
        ["One shell per tab.", "The shell in each terminal tab stays open when you move the panel."],
      ],
      pic: { k: "terminal-side", alt: "Terminal command blocks with a button to attach the latest output." },
    },
    grid: {
      eyebrow: "With the agent",
      title: "Read the output. Approve the next command.",
      body: "Attach a command block to share output you ran. In a supported terminal’s own chat, the agent can run an eligible command after the permission check and read that command’s output. Ave checks the target and prompt again before typing.",
      cards: [
        {
          title: "Requesting the next command",
          body: "Attach the test output, then ask the terminal’s own chat to rerun the test.",
          pic: { k: "terminal-side", alt: "Failed test output and the button to attach the latest output." },
          w: 4,
        },
        {
          title: "The side chat’s target",
          body: "The label above the side-chat input shows its active target.",
          pic: { k: "side-chat-target", alt: "The side chat tab with a Terminal 1 target chip above its composer" },
          w: 2,
        },
        {
          title: "The agent’s own commands",
          body: "Commands the agent runs outside your terminal follow its separate shell permission rules.",
          pic: { k: "approval-shell", alt: "Example approval card showing isolation for an agent shell command." },
          w: 4,
          inset: true,
        },
        {
          title: "Open in workspace",
          body: "An empty side panel opens a terminal, browser, files, sub-agents or a side chat in one click.",
          pic: { k: "workspace-launcher", alt: "The Open in workspace list: Review, Terminal, Browser, Files, Sub-agents, Activity and Side chat, with shortcuts" },
          w: 2,
          inset: true,
        },
      ],
    },
    second: {
      eyebrow: "Shell environment",
      title: "A terminal on your computer",
      body: "Commands you type run in your local shell. Ave can isolate shell commands the agent runs outside that terminal.",
      points: [],
      pic: { k: "settings-sandbox", alt: "Example setting for agent shell isolation." },
      flip: true,
    },
    faqTitle: "Questions",
    faqs: [
      { q: "Does moving a terminal to the main area restart the shell?", a: "No. Move to main area, or dragging the tab, keeps the shell and its output. A terminal shows in one place at a time, and closing its main-area pane ends the shell." },
      { q: "Can I reopen a closed panel?", a: "⌘⇧T opens a new panel of the same kind at the same address. A closed shell process is not revived." },
    ],
    next: {
      doc: "See the workbench guide for terminals and tile layout.",
      feature: "Connect a model with an API key, your own server or a subscription.",
      download: "Getting Ave on macOS, Windows and Linux, and the first-launch steps.",
    },
  },
  models: {
    meta: {
      title: "Models",
      description: "Connect Ave to a model with an API key, an OpenAI-compatible server you run, or a ChatGPT or Claude subscription. One chooser, a fallback chain and reasoning levels.",
    },
    hero: {
      eyebrow: "Models",
      title: "You choose the model, and connect it one of three ways",
      lead: "Add a provider in Settings → Model and save each card. The model list is fetched from the provider, cached, and refreshed once per run or when you press refresh.",
      pic: { k: "settings-model", alt: "The Model settings with a custom OpenAI-compatible provider shown as connected, followed by reasoning and fallback settings" },
    },
    ways: {
      title: "Three ways to connect",
      body: "Models are grouped by provider in the chooser where the connection supports model selection.",
      items: [
        { tag: "API key", title: "With a provider key", points: ["Connect a built-in provider with a key", "Add other providers from Marketplace"] },
        { tag: "Your own server", title: "An OpenAI-compatible endpoint", points: ["A local or company server, by address", "The model list syncs from the endpoint", "Declare image input support yourself if needed"] },
        { tag: "Subscription", title: "ChatGPT and Claude plans", points: ["ChatGPT: sign in in the browser or with a device code, through the codex CLI you installed, run in isolation", "Claude: the official claude CLI Ave discovers automatically, with an app-owned config folder", "Subscription credentials never become API keys"] },
      ],
    },
    first: {
      eyebrow: "From the composer",
      title: "Change the model and reasoning level mid-conversation",
      body: "Click the model name under the composer to open the same chooser. For models that reason, set the reasoning level here.",
      points: [
        ["Fallback chain.", "When a model fails, the next one in the chain takes over that turn."],
        ["No silent switching between routes.", "A subscription route never quietly falls back to an API-key route."],
      ],
      pic: { k: "model-chooser", alt: "The composer’s model chooser with local-model selected and a reasoning slider from None to High" },
    },
    grid: {
      eyebrow: "Managing providers",
      title: "Add, check, and know the limits",
      body: "Provider cards show connection status and the number of models synced. The catalog, your provider and your settings help determine model limits.",
      cards: [
        {
          title: "Add provider",
          body: "Pick a provider such as OpenAI, Anthropic Claude, Google Gemini or OpenRouter from the Add provider menu.",
          pic: { k: "settings-providers", alt: "The Add provider menu in the Model settings listing OpenAI, Moonshot, xAI, Claude Code, Anthropic Claude, Google Gemini and OpenRouter" },
          w: 3,
        },
        {
          title: "Run several conversations at once",
          body: "Each tile runs its own conversation.",
          pic: { k: "app-subagents", alt: "Three tiles, each holding a different conversation" },
          w: 3,
        },
        {
          title: "Every turn on record",
          body: "The audit log records which provider and model each turn ran on.",
          pic: { k: "audit-log", alt: "The audit log table with a turn entry recorded as openai-compatible/local-model" },
          w: 6,
          inset: true,
        },
      ],
    },
    second: {
      eyebrow: "Any model",
      title: "Change the model, keep the workbench",
      body: "This conversation ran on local-model, served by an OpenAI-compatible server. Editing files and running tests work the same whichever provider you connect.",
      points: [
        ["The host decides tools and approvals.", "Permission modes, approvals and the OS sandbox apply the same way whatever the model."],
        ["Automatic compaction.", "When enabled, Ave compacts conversations based on the active model’s effective context limit."],
        ["Usage per model.", "The Usage tab shows tokens and cost per model and exports them as CSV."],
      ],
      pic: { k: "app-conversation", alt: "A conversation where local-model added a --json flag to the export command and reports that all six tests pass" },
      flip: true,
    },
    providers: {
      eyebrow: "Providers",
      title: "Every provider the app knows",
      body: "Built-in providers are ready to configure. Add other providers from Marketplace.",
      builtIn: "Built in",
      packages: "Added as a provider package",
      tags: { gateway: "Gateway", noKey: "No key needed", pkg: (v) => `package ${v}`, notListed: "not in the official catalog" },
    },
    faqTitle: "Questions",
    faqs: [
      { q: "What changes when I connect a Claude subscription?", a: "Ave launches the official claude CLI Ave discovers automatically with an app-owned config folder, and never reads OAuth tokens or reuses API keys. The CLI’s own tools are off; only Ave’s tools are offered, through its MCP bridge. This route has no model choice and no image attachments." },
      { q: "Can I use a model server I run myself?", a: "If it is an OpenAI-compatible endpoint, connect it by address. The model list comes from the server, and you can declare whether it accepts images." },
      { q: "Where does model information come from?", a: "Ave refreshes the public model catalog at most once a day. The request carries no account, key or conversation. Turn refresh off in Settings → Model → Model catalog." },
      { q: "What about a provider that isn’t listed?", a: "Add it as a provider package from a marketplace. The Model tab has a More providers in Marketplace button." },
      { q: "Can I change the usage prices?", a: "Price corrections in the Model tab set dollars per million tokens per model; the Usage tab and its CSV export use those rates." },
    ],
    next: {
      doc: "Adding providers, signing in, subscriptions and the fallback chain, step by step.",
      feature: "Plugins, marketplaces, and what you review before installing.",
      download: "Getting Ave on macOS, Windows and Linux, and the first-launch steps.",
    },
  },
  plugins: {
    meta: {
      title: "Plugins",
      description: "Find plugins, agent plugins, MCP servers and more in Marketplace. Review the source before installing.",
    },
    hero: {
      eyebrow: "Plugins",
      title: "Add extensions to Ave",
      lead: "Add extensions from Marketplace or install a package directly from a supported URL, folder or file. Review the source before confirming.",
      pic: { k: "install-review", alt: "The install review for the Nord theme package showing its source folder, contents hash, compatibility and an Install button" },
    },
    first: {
      eyebrow: "Ways in",
      title: "Marketplaces, git addresses, folders and files",
      body: "Use the Marketplace Add menu to install a package or connect an MCP server.",
      points: [
        ["Official marketplace.", "This source is included with Ave."],
        ["Managed installs.", "See the Marketplace guide for organization policy."],
        ["Install links.", "An ave://install link only opens a confirmation screen; nothing installs until you confirm."],
      ],
      pic: { k: "marketplace-add", alt: "The Marketplace tab’s Add menu: Add marketplace, Install from Git URL or folder, Add MCP server, Create a plugin, Install from file" },
    },
    grid: {
      eyebrow: "Installing",
      title: "What you review is what installs",
      body: "",
      cards: [
        {
          title: "Check the address",
          body: "First it shows what kind of package this is, whether it runs code, and where it comes from.",
          pic: { k: "install-check", alt: "The review step of Install from a git address or folder: a theme package that runs no code" },
          w: 2,
          inset: true,
        },
        {
          title: "The install plan",
          body: "“What you review here is what installs”, with the contents hash and when the plan expires.",
          pic: { k: "install-plan", alt: "The install plan for Nord 1.0.1, bound to the folder’s contents hash, with the time left before it expires" },
          w: 4,
          inset: true,
        },
        {
          title: "Theme settings",
          body: "Select installed themes in Theme settings.",
          pic: { k: "settings-theme", alt: "The color theme list in Theme settings with Moonstone, Gallery and the Tokyo Night theme installed from the marketplace; the dark version shows Tokyo Night turned on" },
          w: 3,
        },
        {
          title: "Providers are packages too",
          body: "A model provider that isn’t built in is added as a marketplace package.",
          pic: { k: "settings-model", alt: "The Model settings with a More providers in Marketplace button at the top right" },
          w: 3,
        },
      ],
    },
    facts: {
      title: "For people who build them",
      items: [
        { title: "How plugins run", body: "An entry plugin is a JavaScript module. Process entries require working extension isolation and are unavailable on Windows." },
        { title: "Alerts by kind", body: "Each alert kind a plugin declares starts on or off at install as the plugin chooses, and you can switch each kind off. Alerts keep to cooldowns and rate limits, as cards or system notifications. A conversation a plugin suggests starts only when you accept it." },
      ],
    },
    catalog: {
      eyebrow: "Official marketplace",
      title: "What the official catalog holds",
      body: "",
      meta: (total, commit) => `${total} packages · catalog commit ${commit}`,
      kinds: { plugin: "Plugins", "agent-plugin": "Agent plugins", mcp: "MCP servers", skill: "Skills", agent: "Agents", theme: "Themes", language: "Languages", provider: "Model providers" },
      more: (n) => `and ${n} more`,
      points: [
        ["Pinned to commits.", "Every catalog version names the git commit it installs from, and the install is bound to that commit."],
        ["Code ships as a release archive.", "A plugin version names its release archive and that archive’s SHA-256, so the catalog pins the exact bytes."],
        ["Compatibility is declared.", "Each version states the oldest Ave it needs; a version that needs a newer Ave is not installed."],
        ["Network access.", "Requests made through Ave follow the plugin’s declared domain list, including redirects."],
      ],
    },
    faqTitle: "Questions",
    faqs: [
      { q: "Where do plugins run?", a: "Executable plugins run in separate processes. Turn on extension isolation separately in Permissions." },
      { q: "Which sites can a plugin reach?", a: "Requests made through Ave are limited to declared domains. Ave also checks redirects." },
      { q: "Are updates automatic?", a: "With automatic updates enabled, eligible updates can apply while conversations are idle. Ordinary updates that change consent for permissions, MCP servers or hooks require review." },
      { q: "Can an organisation manage installs?", a: "A policy file sets allow and block lists, default installs and required installs. Ave attempts eligible required installs regardless of the automatic update setting. Installed required packages cannot be uninstalled or disabled." },
      { q: "Are there limits on marketplace addresses?", a: "Plain http and internal-network addresses ask once; metadata and other unsafe addresses are always refused." },
      { q: "How do I try a plugin I’m building?", a: "Run an unpackaged build with AVE_DEV=1 and choose Settings → Extension Settings → Developer tools → Install from local folder." },
    ],
    next: {
      doc: "The plugin manifest, how plugins run, isolation and network.",
      feature: "Permission modes, approvals, the sandbox and the audit log.",
      download: "Getting Ave on macOS, Windows and Linux, and the first-launch steps.",
    },
  },
  security: {
    meta: {
      title: "Security",
      description: "Ave applies permission modes and deny rules, checks protected actions, shows isolation state and records approvals.",
    },
    hero: {
      eyebrow: "Security",
      title: "See what will change, then allow it",
      lead: "The approval card shows what Ave plans to do and what it can remember.",
      pic: { k: "approval-shell", alt: "An approval card for builtin:bash: medium risk, OS isolation active, a temporary HOME for each command, and Deny, Allow for session and Allow once" },
    },
    first: {
      eyebrow: "Permission modes",
      title: "You decide how often it asks",
      body: "Deny rules and checks for protected actions apply in every mode.",
      points: [
        ["Default.", "The default for new installs. Ordinary reads and proven read-only sandboxed commands are allowed; file changes and other actions ask."],
        ["Allow writes.", "Recoverable project file edits and safe sandboxed commands are allowed. Outside-project writes, host shells, network calls, secret-file reads and other MCP actions ask."],
        ["auto.", "Allows the same actions as Allow writes, then reviews other eligible requests. Low and medium risk allow; high risk and errors ask a person."],
        ["Allow.", "Ordinary actions can proceed. Some protected actions may still need one-time approval."],
      ],
      pic: { k: "settings-permissions", alt: "Permissions settings showing auto and Allow, owner-away auto-skip at 0 (unlimited), and a redacted Recently denied entry" },
    },
    grid: {
      eyebrow: "In the app",
      title: "Approvals, isolation and a record",
      body: "A remembered MCP approval covers that tool on that server with any arguments.",
      cards: [
        {
          title: "Approving a file write",
          body: "The card names the file being changed, and says exactly what would be remembered if you allow it always.",
          pic: { k: "approval-edit", alt: "An approval card for builtin:edit_file: medium risk, write category, and what Always allow would remember for this file and folder" },
          w: 3,
          inset: true,
        },
        {
          title: "Approving a browser action",
          body: "For tabs you opened, choose how Ave asks during the conversation. The card illustrates an earlier interface.",
          pic: { k: "browser-approval", alt: "Example approval card for a click in an agent tab." },
          w: 3,
          inset: true,
        },
        {
          title: "The OS sandbox",
          body: "Ave can isolate agent shell commands. Extension isolation is a separate setting.",
          pic: { k: "settings-sandbox", alt: "The OS Tool Sandbox setting turned on, describing how it confines file writes, processes and network on macOS" },
          w: 4,
        },
        {
          title: "The audit log",
          body: "The audit log records approvals.",
          pic: { k: "audit-log", alt: "The Audit tab’s results table listing turn, tool_call, allow, approval and ask entries" },
          w: 2,
          inset: true,
        },
      ],
    },
    second: {
      eyebrow: "Verified installs",
      title: "Plugins follow the same rules",
      body: "Executable plugins run in separate processes. Ave checks requests it sends against the plugin’s declared domains, including redirects.",
      points: [
      ],
      pic: { k: "install-plan", alt: "An install plan bound to the hash of the reviewed contents, with the time left before it expires" },
      flip: true,
    },
    facts: {
      title: "Also decided for you",
      items: [
        { title: "Allowed folders", body: "Automatic file changes are limited to the project root and project folders you add. App home and temporary folders are not projects. When an outside write needs approval, one card also offers a folder grant." },
        { title: "Policy files", body: "Users and administrators can each keep a policy.json, and a valid administrator policy locks the settings it covers." },
      ],
    },
    faqTitle: "Questions",
    faqs: [
      { q: "What does Always allow remember?", a: "It remembers the displayed tool, target and scope for the duration you choose. MCP tool approval can cover every argument of that tool on the same server. Deny/ask rules and mandatory approvals still apply." },
      { q: "Who approves when I’m away or a routine runs?", a: "Unattended runs deny requests that need a person’s approval. If the app stays open while you’re away, cards wait according to your settings. Use Recently denied to retry eligible requests with a fresh approval." },
      { q: "Which paths are always blocked?", a: "App-owned credential stores are always blocked. Ordinary secret-file reads follow the mode and rules; writes follow ordinary project and checkpoint rules. Protected configuration paths need one-time approval in every mode." },
      { q: "Does the Windows installer create a sandbox account?", a: "Some older installers, including 0.15.0, attempted to create a sandbox account. Installers after 0.15.0 create none." },
      { q: "Is the OS sandbox on by default?", a: "Shell isolation is on by default on macOS and Linux. Plugin worker confinement is a separate opt-in. Permissions settings show support and the current state." },
    ],
    next: {
      doc: "Permission modes, how a request is decided, allowed folders, the sandbox and the audit log.",
      feature: "",
      download: "Getting Ave on macOS, Windows and Linux, and the first-launch steps.",
    },
  },
};

export function featurePage(locale: Locale, feature: Feature): FeaturePage {
  return (locale === "en" ? en : ko)[feature];
}
