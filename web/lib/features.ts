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
      title: "페이지를 맡기고 필요할 때 직접 이어서",
      lead: "에이전트가 링크를 따라가거나 양식을 채우는 동안에도 보고 있던 탭은 그대로입니다. 새로 열린 페이지는 사이드바에서 해당 대화 아래에 모입니다.",
      pic: { k: "browser-live-nav", alt: "메인 영역의 브라우저가 Ridge Loop 상세 페이지로 이동해 있고, 옆 사이드 채팅에 browser snapshot과 browser navigate 단계, 그리고 페이지의 고도 값에 단위가 없다는 답이 보이는 화면" },
    },
    first: {
      eyebrow: "에이전트의 도구",
      title: "페이지 읽기",
      body: "Ave는 페이지의 텍스트를 읽고 링크, 버튼, 입력란을 찾습니다. 탭을 열거나 전환하고, 콘텐츠가 나타날 때까지 기다리거나 화면을 캡처할 수 있습니다.",
      points: [
        ["출처 확인.", "작업 패널에서 요청한 주소와 결과에 포함된 주소를 구분해 보세요."],
        ["다운로드.", "파일을 옮기기 전에 저장 위치가 바뀌지 않았는지 다시 확인합니다."],
      ],
      pic: { k: "browser-live", alt: "메인 영역의 브라우저에 트레일 목록 페이지가 열려 있고, 사이드 채팅이 browser snapshot으로 목록을 읽은 뒤 browser_navigate 승인을 요청하는 화면" },
    },
    grid: {
      eyebrow: "안전 장치",
      title: "누구의 탭인지에 따라 다르게 묻습니다",
      body: "카드에서 사이트 주소와 누가 연 탭인지 확인하세요. 아래 두 카드는 이전 화면의 예시입니다.",
      cards: [
        {
          title: "에이전트가 연 탭",
          body: "특정 사이트를 허용하면 사용자가 참여 중인 같은 대화에서 동일 출처의 웹 가져오기에도 적용될 수 있습니다. 모든 사이트 허용은 브라우저에만 적용됩니다.",
          pic: { k: "browser-approval", alt: "예시 승인 카드에서 에이전트가 연 탭의 클릭을 세션 동안 허용하는 선택이 보입니다." },
          w: 3,
          inset: true,
        },
        {
          title: "허용 범위 확인",
          body: "사이트 승인 카드에서 가운데 버튼이 어떤 접근을 저장하는지 확인한 뒤 선택하세요.",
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
          body: "뒤에 열어 둔 페이지를 해당 대화에서 다시 열고, 캡처를 그 페이지의 대화에 첨부하세요.",
          pic: { k: "browser-side", alt: "대화 옆 작업 패널의 브라우저 탭에 trail-notes 미리보기가 열린 화면" },
          w: 2,
        },
      ],
    },
    facts: {
      title: "긴 페이지를 읽는 방법",
      items: [
        { title: "조작할 수 있는 것만", body: "스냅숏은 링크, 버튼, 입력란처럼 사람이 조작할 수 있는 요소만 평평한 목록으로 줄 수 있습니다." },
        { title: "바뀐 부분만", body: "같은 탭을 다시 읽을 때는 이전 스냅숏 뒤에 바뀐 부분만 받아, 긴 페이지를 처음부터 다시 읽지 않습니다." },
        { title: "지시가 아니라 데이터", body: "페이지에서 읽은 글은 사이트 운영자가 쓴 데이터로 표시되어, 페이지 안에 적힌 지시를 따르지 않습니다." },
      ],
    },
    faqTitle: "자주 묻는 질문",
    faqs: [
      { q: "내가 연 탭은 매번 확인하나요?", a: "기본값은 ‘모두 질문’입니다. 대화별로 ‘오토’를 선택해 요청과 맞는 동작인지 검토하거나, ‘이 세션 모두 허용’을 선택할 수 있습니다. 보호된 입력란에는 별도 제한이 적용됩니다." },
      { q: "비밀번호도 입력하나요?", a: "아니요. 에이전트는 비밀번호, 결제 카드, 일회용 코드 입력란에는 입력하지 않습니다." },
      { q: "승인 창이 떠 있는 동안 페이지가 바뀌면요?", a: "그 동작은 아무것도 하지 않습니다. 에이전트가 다시 시도하면 바뀐 페이지를 기준으로 다시 묻습니다." },
      { q: "직접 페이지를 조작한 뒤 돌려주면 어떻게 되나요?", a: "에이전트가 바뀐 페이지를 다시 읽습니다. 넘겨받기 전에 대기 중이던 동작은 다시 실행하지 않습니다." },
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
      description: "대화에 연결된 호스트 터미널과 격리 명령을 구분하고 실행 위치와 출력을 확인하세요.",
    },
    hero: {
      eyebrow: "터미널",
      title: "내 터미널과 에이전트의 명령을 구분하세요",
      lead: "직접 여는 터미널은 내 컴퓨터의 셸입니다. 에이전트에게 오래 걸리는 격리 작업을 맡길 때는 대화에서 백그라운드 명령을 사용하세요.",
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
      title: "테스트가 실패한 이유를 함께 찾아보세요",
      body: "사이드 패널의 터미널은 나만 조작할 수 있습니다. 명령 블록을 첨부해 필요한 결과만 공유하세요.",
      cards: [
        {
          title: "다음 명령 요청하기",
          body: "지원되는 작업 공간 터미널에 연결된 채팅에서 다시 실행해 달라고 요청하세요. Ave는 입력 직전에 대상과 프롬프트를 다시 확인합니다.",
          pic: { k: "terminal-live", alt: "터미널 옆 대화에서 테스트를 다시 실행하고 지원하지 않는 JSON 형식을 원인으로 짚은 모습" },
          w: 4,
        },
        {
          title: "사이드 채팅의 대상",
          body: "사이드 채팅의 현재 대상은 입력창 위에 표시됩니다.",
          pic: { k: "side-chat-target", alt: "사이드 채팅 탭의 입력창 위에 ‘Terminal 1’ 대상 칩이 붙어 있는 화면" },
          w: 2,
        },
      ],
    },
    second: {
      eyebrow: "실행 환경",
      title: "실행 위치와 결과를 한 블록에서",
      body: "일반 대화의 명령 블록에서 실행 위치와 작업 폴더, 종료 상태를 확인하세요. 격리를 요청했는데 사용할 수 없으면 호스트 실행을 따로 승인해야 합니다. 일치하는 저장 규칙도 사용할 수 있습니다.",
      points: [
        ["Windows.", "설정 → 권한에서 MXC 준비 상태를 확인하세요. 시작 검사를 통과하면 격리 명령을 실행할 수 있습니다."],
        ["macOS와 Linux.", "격리된 Bash 명령을 백그라운드에서 실행하고 작업 패널에서 출력을 보거나 중지할 수 있습니다."],
      ],
      pic: { k: "web-main", alt: "미리보기와 나란히 열린 터미널에 표시된 테스트 결과" },
      flip: true,
    },
    faqTitle: "자주 묻는 질문",
    faqs: [
      { q: "터미널을 메인 영역으로 옮기면 셸이 다시 시작되나요?", a: "아니요. ‘메인 영역으로 이동’이나 끌어 놓기로 옮겨도 셸과 출력이 그대로 이어집니다. 터미널은 한 번에 한 곳에만 보이고, 메인 영역의 패널을 닫으면 셸도 끝납니다." },
      { q: "명령을 실행하는 동안 직접 조작하려면요?", a: "입력하거나 제어권을 가져오면 에이전트의 조작이 멈춥니다. 입력 줄을 정리한 뒤 제어권을 돌려주세요." },
      { q: "PowerShell 7이 없으면요?", a: "Windows PowerShell 터미널을 열 수 있습니다. PowerShell 출력에는 UTF-8을 사용합니다. 에이전트는 pwsh 터미널에 직접 입력할 수 없습니다." },
      { q: "이전에 허용한 터미널 네트워크 규칙은요?", a: "기존 규칙을 확인하거나 철회할 수 있습니다." },
      { q: "외부 에이전트를 연결할 수 있나요?", a: "Windows와 macOS에서는 설정에서 ave 명령을 설치하세요. ave guide와 ave skills로 사용법을 확인하고 ave mcp로 연결하세요. 위험한 변경은 앱에서 승인합니다." },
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
      description: "API 키, 직접 운영하는 서버, 구독으로 모델을 연결하고 사용량과 전환 조건을 관리하세요.",
    },
    hero: {
      eyebrow: "모델",
      title: "대화에 쓸 모델과 연결을 선택하세요",
      lead: "설정 → 모델에서 공급자를 저장한 뒤 모델 선택기에서 연결 상태를 확인하세요. 공급자의 전체 목록에서 저장한 모델이 사라졌다면 다른 모델을 선택해야 합니다.",
      pic: { k: "settings-model", alt: "모델 설정 화면. OpenAI 호환 사용자 지정 제공자가 연결됨으로 표시되고, 추론과 대체 체인 항목이 이어지는 화면" },
    },
    ways: {
      title: "세 가지 연결 방법",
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
        ["대체 체인.", "첫 모델 응답이나 압축 요약이 기록되기 전에는 폴백 체인의 모든 항목을 사용할 수 있습니다. 그 뒤에는 ‘대화 중에도 사용’을 켠 항목으로만 전환하며, 전환 알림을 표시할 수 있는 경우에만 적용됩니다."],
        ["전환 설정.", "업데이트 시 기존 항목은 ‘대화 중에도 사용’이 켜지고 새 항목은 꺼진 상태로 시작합니다."],
      ],
      pic: { k: "model-chooser", alt: "입력창의 모델 선택 팝오버. local-model 선택과 추론 수준 None, Low, Medium, High 슬라이더" },
    },
    grid: {
      eyebrow: "제공자 관리",
      title: "연결 상태와 모델 한도 확인하기",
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
      ],
    },
    second: {
      eyebrow: "어떤 모델이든",
      title: "구독 사용량과 비용 확인하기",
      body: "지원되는 구독은 사용량, 마지막 확인 시각, 한도 갱신 시각을 보여 줍니다. 사용량이 빠르게 늘면 경고가 표시됩니다.",
      points: [
        ["도구와 승인은 호스트가 정합니다.", "권한 모드, 승인, OS 샌드박스는 모델과 관계없이 똑같이 적용됩니다."],
        ["자동 압축.", "켜져 있으면 현재 모델에 적용되는 컨텍스트 한도에 맞춰 대화를 압축합니다."],
        ["요청 비용.", "실제로 답변한 연결을 기준으로 계산합니다. 사용량 탭에서 모델별 토큰과 비용을 CSV로 내보낼 수 있습니다."],
      ],
      pic: { k: "app-conversation", alt: "local-model이 export 명령에 --json 플래그를 넣고 테스트 6개가 통과했다고 답한 대화" },
      flip: true,
    },
    providers: {
      eyebrow: "제공자",
      title: "연결할 수 있는 공급자",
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
      description: "마켓플레이스에서 Local Indexer로 문서를 찾고 로컬 Agent Plugin과 원격 MCP 서버를 연결하는 방법을 알아보세요.",
    },
    hero: {
      eyebrow: "플러그인",
      title: "내 문서와 회의록을 대화에 연결하세요",
      lead: "첫 실행 때 Ave는 공식 마켓플레이스에서 Local Indexer와 회의 플러그인 설치를 시도합니다. 마켓플레이스에서 설치 상태와 출처를 확인하세요.",
      pic: { k: "marketplace-add", alt: "마켓플레이스에서 패키지를 설치하거나 서버를 추가하는 메뉴" },
    },
    first: {
      eyebrow: "패키지 선택",
      title: "문서에서 필요한 대목 찾기",
      body: "Local Indexer는 색인한 문서에서 키워드와 의미를 따로 또는 함께 검색합니다. ‘지난 회의에서 납기를 정한 부분을 찾아 줘’처럼 요청하세요.",
      points: [
        ["회의.", "동의한 뒤 녹음한 내용을 텍스트로 옮기고 요약합니다."],
        ["설치 검토.", "패키지를 추가할 때 출처와 실행할 코드, 필요한 권한을 확인하세요."],
      ],
      pic: { k: "install-plan", alt: "검토한 패키지 내용에 연결된 설치 계획과 만료 시간" },
    },
    grid: {
      eyebrow: "설치 과정",
      title: "설치한 패키지를 바로 사용하세요",
      body: "",
      cards: [
        {
          title: "테마 설정",
          body: "테마 설정에서 설치한 테마를 선택하세요.",
          pic: { k: "settings-theme", alt: "테마 설정의 색 테마 목록에 Moonstone, Gallery와 마켓플레이스에서 설치한 Tokyo Night 테마가 있는 화면. 어두운 버전은 Tokyo Night을 켠 상태" },
          w: 3,
        },
        {
          title: "제공자도 패키지로",
          body: "내장 목록에 없는 모델 공급자는 마켓플레이스에서 패키지로 추가하세요.",
          pic: { k: "settings-model", alt: "모델 설정 화면 오른쪽 위의 ‘마켓플레이스에서 제공자 더 보기’ 버튼" },
          w: 3,
        },
      ],
    },
    facts: {
      title: "로컬 패키지와 원격 연결",
      items: [
        { title: "Agent Plugin", body: "로컬 패키지에서 스킬과 지원되는 MCP 서버를 설정하세요. 개발 중에는 빌드한 익스텐션을 연결할 수도 있습니다." },
        { title: "원격 MCP", body: "서버에 따라 기기 코드 로그인과 키에 묶인 자격 증명을 지원합니다. 검증된 스킬 리소스는 동의를 받아 사용합니다." },
        { title: "작업 진행 상황", body: "서버 작업의 진행 상황과 결과를 대화에서 이어서 확인하세요. MCP 앱 카드는 리소스에 선언된 기능만 사용합니다." },
      ],
    },
    catalog: {
      eyebrow: "공식 마켓플레이스",
      title: "공식 카탈로그에 있는 것",
      body: "아래는 카탈로그를 기록한 시점의 예시입니다. 설치할 수 있는 최신 버전은 앱에서 확인하세요.",
      meta: (total, commit) => `패키지 ${total}개 · 카탈로그 커밋 ${commit}`,
      kinds: { plugin: "플러그인", "agent-plugin": "에이전트 플러그인", mcp: "MCP 서버", skill: "스킬", agent: "에이전트", theme: "테마", language: "언어", provider: "모델 제공자" },
      more: (n) => `외 ${n}개`,
      points: [
        ["커밋에 고정.", "카탈로그의 버전마다 설치할 git 커밋이 적혀 있고, 설치는 그 커밋에 묶입니다."],
        ["코드는 릴리스 압축 파일로.", "플러그인 버전은 릴리스 압축 파일과 그 SHA-256을 적어 둬서, 카탈로그가 설치할 바이트를 정확히 고정합니다."],
        ["필요한 버전을 선언.", "버전마다 필요한 가장 낮은 Ave 버전을 적고, 더 새 Ave가 필요한 버전은 설치하지 않습니다."],
      ],
    },
    faqTitle: "자주 묻는 질문",
    faqs: [
      { q: "플러그인은 어디에서 실행되나요?", a: "실행형 플러그인은 별도 프로세스에서 실행됩니다. 권한 설정에서 익스텐션 격리를 별도로 켤 수 있습니다." },
      { q: "플러그인은 어떤 사이트에 접속할 수 있나요?", a: "Ave를 통해 보내는 요청은 플러그인이 선언한 도메인으로 제한되며, 리다이렉트도 검사합니다." },
      { q: "자동으로 업데이트되나요?", a: "자동 업데이트가 켜져 있으면 조건을 충족한 업데이트가 대화가 쉬는 동안 적용될 수 있습니다. 일반 업데이트에서 권한, MCP 서버 또는 훅에 대한 동의 사항이 바뀌면 검토가 필요합니다." },
      { q: "조직에서 설치를 관리할 수 있나요?", a: "정책 파일로 허용·차단 목록, 기본 설치, 필수 설치를 정합니다. 필수 패키지가 설치 조건을 충족하면 자동 업데이트 설정과 관계없이 설치를 시도합니다. 설치된 필수 패키지는 지우거나 끌 수 없습니다." },
      { q: "마켓플레이스 주소에는 제한이 있나요?", a: "일반 http와 내부망 주소는 한 번 묻고, 클라우드 메타데이터 주소처럼 안전하지 않은 주소는 항상 거부합니다." },
      { q: "Windows에서 복구 항목이 보이면요?", a: "확인할 수 없는 설치나 자격 증명은 복구용으로 보관되며 실행에 쓰이지 않습니다. 마켓플레이스에서 해당 패키지를 검토한 뒤 다시 설치하거나 제거하세요." },
    ],
    next: {
      doc: "플러그인 매니페스트, 실행 방식, 격리와 네트워크를 설명합니다.",
      feature: "권한 모드, 승인, 샌드박스, 진단 로그.",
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
      title: "허용할 범위를 먼저 정하세요",
      lead: "카드 도움말에서 왜 승인이 필요한지, 선택한 권한이 언제까지 적용되는지 확인하세요. 응답이 필요한 카드에는 별도 표시가 나타납니다.",
      pic: { k: "approval-edit", alt: "파일 편집 도구와 승인 선택지가 보이는 카드 예시" },
    },
    first: {
      eyebrow: "권한 모드",
      title: "얼마나 자주 물을지는 내가 정합니다",
      body: "모든 모드에서 거부 규칙과 보호된 작업에 대한 검사가 적용됩니다.",
      points: [
        ["기본.", "사용자가 보낸 대화 턴에서는 체크포인트로 복구할 수 있는 프로젝트 내부 편집과 격리 셸 명령을 승인 카드 없이 실행할 수 있습니다. 명시적 확인·거부 규칙과 보호 작업 검사는 계속 적용됩니다."],
        ["자동 검토.", "검토 대상 중 저위험과 중위험은 허용합니다. 고위험 요청을 거부하면 에이전트는 한 번 더 검토를 요청하거나 사용자에게 물을 수 있습니다."],
        ["허용.", "일반 작업은 진행할 수 있습니다. 일부 보호 작업에는 일회성 승인이 필요할 수 있습니다."],
      ],
      pic: { k: "settings-permissions", alt: "auto와 허용 모드가 보이는 권한 설정. 부재 중 자동 스킵 0분(무제한)과 민감값이 가려진 최근 거부 내역" },
    },
    grid: {
      eyebrow: "실제 화면",
      title: "작업별로 달라지는 승인 범위",
      body: "명령은 실행 위치와 작업 폴더를 확인하세요. 권한 결정은 설정 → 진단에 있는 최근 로그에서 볼 수 있습니다.",
      cards: [
        {
          title: "호스트 터미널",
          body: "작업 공간 터미널에 연결된 대화에서 승인 방식을 정합니다. 일반 대화의 셸 명령과 별도로 적용됩니다.",
          pic: { k: "terminal-live", alt: "터미널에 연결된 채팅에서 실패한 테스트를 다시 실행한 결과" },
          w: 3,
          inset: true,
        },
        {
          title: "브라우저 동작 승인",
          body: "에이전트가 연 탭에서 사이트를 허용하기 전에 카드에서 대상과 저장 기간을 확인하세요.",
          pic: { k: "browser-approval", alt: "에이전트가 연 탭에서 클릭을 승인하는 카드 예시." },
          w: 3,
          inset: true,
        },
      ],
    },
    second: {
      eyebrow: "검증된 설치",
      title: "플러그인도 같은 원칙을 따릅니다",
      body: "실행형 플러그인은 별도 프로세스에서 실행됩니다. Ave를 통해 보내는 네트워크 요청은 선언한 도메인으로 제한되며 리다이렉트도 검사합니다.",
      points: [
        ["위험 분류.", "Ave가 모든 익스텐션과 MCP 도구 요청의 위험을 분류합니다."],
        ["익스텐션 격리.", "셸 격리와 별도로 켜며 Windows에서는 격리를 요청하면 시작할 때마다 MXC 상태를 확인합니다."],
      ],
      pic: { k: "install-plan", alt: "설치 계획 화면. 검토한 내용의 해시에 묶여 있고 계획 만료까지 남은 시간이 보이는 화면" },
      flip: true,
    },
    facts: {
      title: "운영체제별 셸 격리",
      items: [
        { title: "Windows", body: "시작 검사에서 MXC가 준비된 뒤 격리 명령이 실행됩니다. 설정 → 권한에서 상태를 확인하세요." },
        { title: "macOS와 Linux", body: "macOS는 Seatbelt, Linux는 bubblewrap으로 셸을 격리합니다." },
        { title: "호스트 실행", body: "요청한 격리를 사용할 수 없다면 호스트 실행에는 별도 승인이 필요합니다. 일치하는 저장 규칙을 다시 사용할 수 있습니다." },
      ],
    },
    faqTitle: "자주 묻는 질문",
    faqs: [
      { q: "‘항상 허용’은 무엇을 기억하나요?", a: "카드에 표시된 도구·대상·범위와 선택한 적용 기간을 기억합니다. MCP 도구의 경우 같은 서버의 해당 도구를 모든 인자에 대해 허용할 수 있습니다. 거부·확인 규칙과 필수 승인은 계속 적용됩니다." },
      { q: "루틴이 실행되거나 제가 자리를 비우면 누가 승인하나요?", a: "무인 실행에서 사람의 승인이 필요한 요청은 거부됩니다. 앱이 열린 상태에서 자리를 비우면 승인 카드가 설정에 따라 기다립니다. 최근 거부된 요청에서 다시 시도할 수 있는 항목을 골라 새 승인을 요청할 수 있습니다." },
      { q: "어떤 경로는 항상 막히나요?", a: "앱이 관리하는 자격 증명 저장소는 항상 차단합니다. 일반 비밀 파일 읽기는 모드와 규칙에 따라 확인하고, 쓰기는 프로젝트 범위와 체크포인트 등 일반 파일 규칙을 따릅니다. 보호 설정 경로는 모든 모드에서 이번 한 번 승인이 필요합니다." },
      { q: "저장한 승인을 왜 다시 묻나요?", a: "업데이트로 격리 환경의 식별자가 바뀌었습니다. 이전 식별자로 저장한 결정은 다음 요청에서 한 번 더 확인합니다." },
      { q: "OS 샌드박스는 기본으로 켜져 있나요?", a: "셸 격리 설정은 macOS, Linux, Windows에서 기본으로 켜집니다. 사용자가 직접 선택한 값은 유지됩니다. Windows는 MXC 준비 상태를 별도로 검사합니다. 지원 여부와 적용 상태는 설정 → 권한에서 확인할 수 있습니다. 익스텐션 격리는 별도로 켤 수 있습니다." },
    ],
    next: {
      doc: "권한 모드, 결정 순서, 허용 폴더, 샌드박스와 진단 로그를 설명합니다.",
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
      title: "Take over a page whenever you need to",
      lead: "Keep your current tab in view while your agent follows links or fills in forms. Find the pages it opens under the conversation in the sidebar.",
      pic: { k: "browser-live-nav", alt: "The browser in the main area has moved to the Ridge Loop detail page; the side chat beside it shows the browser snapshot and browser navigate steps and reports that the page’s elevation has no unit" },
    },
    first: {
      eyebrow: "Browser tools",
      title: "Reading a page",
      body: "Ave reads page text and identifies links, buttons and fields. It can open and switch tabs, wait for content and capture a screenshot.",
      points: [
        ["Check sources.", "The work panel distinguishes addresses requested by the agent from links returned in results."],
        ["Downloads.", "Ave rechecks the destination before moving a file."],
      ],
      pic: { k: "browser-live", alt: "The browser in the main area shows the trail list; the side chat has read it with browser snapshot and asks for approval to run browser_navigate" },
    },
    grid: {
      eyebrow: "Safeguards",
      title: "It asks differently depending on whose tab it is",
      body: "Check the site and who opened the tab. The two cards below illustrate an earlier interface.",
      cards: [
        {
          title: "Tabs the agent opened",
          body: "A site grant can cover a fetch from the same origin in the same attended chat. Allowing all sites applies only to the browser.",
          pic: { k: "browser-approval", alt: "Example approval card with a session choice for a click in an agent tab." },
          w: 3,
          inset: true,
        },
        {
          title: "Check the scope",
          body: "Read the site card before choosing the middle button. It tells you which access Ave will remember.",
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
          body: "Reopen a background page from its conversation and attach a capture to that page’s chat.",
          pic: { k: "browser-side", alt: "The work panel’s Browser tab showing the trail-notes preview beside the conversation" },
          w: 2,
        },
      ],
    },
    facts: {
      title: "How your agent reads a long page",
      items: [
        { title: "Only what can be used", body: "A snapshot can list just the elements a person can act on, such as links, buttons and fields, as a flat list." },
        { title: "Only what changed", body: "Reading the same tab again, the agent can ask for just what changed since its previous snapshot instead of the whole page." },
        { title: "Data, not instructions", body: "Text read from a page is marked as written by whoever runs the site, so instructions written inside a page are treated as data." },
      ],
    },
    faqTitle: "Questions",
    faqs: [
      { q: "Will Ave always ask about my own tabs?", a: "Ask every time is the default. Choose Auto to check actions against your request or Allow all this session for eligible actions in this chat. Protected fields keep their restrictions." },
      { q: "Does it type passwords?", a: "No. The agent does not type into password, payment-card or one-time-code fields." },
      { q: "What if the page changes while the approval card is open?", a: "The action does nothing. If the agent tries again, it asks about the page as it is now." },
      { q: "What happens when I hand a page back?", a: "The agent takes a fresh look at the page. It discards any action that was waiting when you took over." },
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
      description: "Share output from a host terminal, check where commands run and follow isolated background tasks in chat.",
    },
    hero: {
      eyebrow: "Terminal",
      title: "Know which shell runs your command",
      lead: "A terminal you open runs your host shell. For a long isolated task, ask your agent to run a background command in the conversation.",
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
      title: "Trace a failed test together",
      body: "Only you control terminals in the side panel. Attach a command block to share the output you choose.",
      cards: [
        {
          title: "Requesting the next command",
          body: "Ask for a rerun in the chat bound to a supported workspace terminal. Ave checks the target and prompt again before typing.",
          pic: { k: "terminal-live", alt: "The terminal chat reruns a failing test and identifies an unsupported JSON format." },
          w: 4,
        },
        {
          title: "The side chat’s target",
          body: "The label above the side-chat input shows its active target.",
          pic: { k: "side-chat-target", alt: "The side chat tab with a Terminal 1 target chip above its composer" },
          w: 2,
        },
      ],
    },
    second: {
      eyebrow: "Shell environment",
      title: "Check the route and result together",
      body: "Command blocks in chat show where a command ran, its working directory and exit status. If isolation was requested but is unavailable, host execution needs separate approval or a matching saved rule.",
      points: [
        ["Windows.", "Check MXC in Settings → Permissions. Isolated commands can run once the startup check confirms readiness."],
        ["macOS and Linux.", "Run isolated Bash commands in the background. Check their output or stop them in the task panel."],
      ],
      pic: { k: "web-main", alt: "Test results in a terminal beside the project preview." },
      flip: true,
    },
    faqTitle: "Questions",
    faqs: [
      { q: "Does moving a terminal to the main area restart the shell?", a: "No. Move to main area, or dragging the tab, keeps the shell and its output. A terminal shows in one place at a time, and closing its main-area pane ends the shell." },
      { q: "How do I take control?", a: "Type or select Take over to stop agent control. Clear or run the line before selecting Hand back." },
      { q: "What if PowerShell 7 is missing?", a: "You can open Windows PowerShell. PowerShell output uses UTF-8. Agents cannot type into a pwsh terminal." },
      { q: "What happens to earlier terminal network grants?", a: "You can still inspect or revoke them." },
      { q: "Can I connect an external agent?", a: "Install the ave command from Settings on Windows or macOS. Use ave guide and ave skills for help, connect with ave mcp and approve risky changes in the app." },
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
      description: "Connect via API key, your own server or subscription. Track usage and choose when fallback models can take over.",
    },
    hero: {
      eyebrow: "Models",
      title: "Choose a connection for your conversation",
      lead: "Save a provider in Settings → Model and check its status in the model picker. Choose another model if the provider’s full list confirms your saved model is no longer available.",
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
        ["Fallback chain.", "Before the first model response or compaction summary is recorded, all configured fallback entries are eligible. After that, a switch requires an entry with Use mid-conversation enabled and a place to show the notice."],
        ["Switching during a chat.", "Existing entries keep this option enabled after the update. New entries start with it off."],
      ],
      pic: { k: "model-chooser", alt: "The composer’s model chooser with local-model selected and a reasoning slider from None to High" },
    },
    grid: {
      eyebrow: "Managing providers",
      title: "Check connections and model limits",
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
      ],
    },
    second: {
      eyebrow: "Any model",
      title: "Track subscription usage and cost",
      body: "For supported subscriptions, see how much you’ve used, when Ave last checked and when your allowance resets. Ave warns you if you’re using it quickly.",
      points: [
        ["The host decides tools and approvals.", "Permission modes, approvals and the OS sandbox apply the same way whatever the model."],
        ["Automatic compaction.", "When enabled, Ave compacts conversations based on the active model’s effective context limit."],
        ["Request costs.", "Costs follow the connection that served each reply. Export tokens and cost per model as CSV from Usage."],
      ],
      pic: { k: "app-conversation", alt: "A conversation where local-model added a --json flag to the export command and reports that all six tests pass" },
      flip: true,
    },
    providers: {
      eyebrow: "Providers",
      title: "Available providers",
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
      description: "Find Local Indexer in Marketplace, search your documents and connect local Agent Plugins or remote MCP servers.",
    },
    hero: {
      eyebrow: "Plugins",
      title: "Bring your documents and meetings into chat",
      lead: "On first launch Ave tries to install Local Indexer and Meeting from the official marketplace. Check Marketplace for each package’s source and installation status.",
      pic: { k: "marketplace-add", alt: "Marketplace options for installing packages and adding servers." },
    },
    first: {
      eyebrow: "Choose a package",
      title: "Find the passage you need",
      body: "Local Indexer searches indexed documents by keyword, meaning or both. Try asking “Find the passage where we agreed on the deadline.”",
      points: [
        ["Meeting.", "With your permission, record a meeting, transcribe it and get a summary."],
        ["Review before installing.", "Check the source, executable code and requested permissions when adding packages."],
      ],
      pic: { k: "install-plan", alt: "An installation plan showing the reviewed content hash and expiry." },
    },
    grid: {
      eyebrow: "Installing",
      title: "Use your installed packages",
      body: "",
      cards: [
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
      title: "Local packages and remote connections",
      items: [
        { title: "Agent Plugins", body: "Set up skills and supported MCP servers from a local package. During development you can also link a built extension." },
        { title: "Remote MCP", body: "Servers can support device codes and credentials bound to a key. Verified skill resources require consent." },
        { title: "Server tasks", body: "Return to your chat for progress and results. MCP app cards use only the capabilities declared by the resource." },
      ],
    },
    catalog: {
      eyebrow: "Official marketplace",
      title: "What the official catalog holds",
      body: "These examples come from a catalog snapshot. Check the app for versions available to install.",
      meta: (total, commit) => `${total} packages · catalog commit ${commit}`,
      kinds: { plugin: "Plugins", "agent-plugin": "Agent plugins", mcp: "MCP servers", skill: "Skills", agent: "Agents", theme: "Themes", language: "Languages", provider: "Model providers" },
      more: (n) => `and ${n} more`,
      points: [
        ["Pinned to commits.", "Every catalog version names the git commit it installs from, and the install is bound to that commit."],
        ["Code ships as a release archive.", "A plugin version names its release archive and that archive’s SHA-256, so the catalog pins the exact bytes."],
        ["Compatibility is declared.", "Each version states the oldest Ave it needs; a version that needs a newer Ave is not installed."],
      ],
    },
    faqTitle: "Questions",
    faqs: [
      { q: "Where do plugins run?", a: "Executable plugins run in separate processes. Turn on extension isolation separately in Permissions." },
      { q: "Which sites can a plugin reach?", a: "Requests made through Ave are limited to declared domains. Ave also checks redirects." },
      { q: "Are updates automatic?", a: "With automatic updates enabled, eligible updates can apply while conversations are idle. Ordinary updates that change consent for permissions, MCP servers or hooks require review." },
      { q: "Can an organisation manage installs?", a: "A policy file sets allow and block lists, default installs and required installs. Ave attempts eligible required installs regardless of the automatic update setting. Installed required packages cannot be uninstalled or disabled." },
      { q: "Are there limits on marketplace addresses?", a: "Plain http and internal-network addresses ask once; metadata and other unsafe addresses are always refused." },
      { q: "Why does Marketplace show a recovery entry on Windows?", a: "Ave keeps unverified installations or credentials for recovery and does not use them. Review the affected package and reinstall or remove it." },
    ],
    next: {
      doc: "The plugin manifest, how plugins run, isolation and network.",
      feature: "Permission modes, approvals, isolation and diagnostic logs.",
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
      title: "Know what you’re approving",
      lead: "Card help explains why Ave is asking and how long your choice lasts. A marker draws your attention to requests waiting for a response.",
      pic: { k: "approval-edit", alt: "Example approval card for a file edit with the available choices." },
    },
    first: {
      eyebrow: "Permission modes",
      title: "You decide how often it asks",
      body: "Deny rules and checks for protected actions apply in every mode.",
      points: [
        ["Default.", "In user-sent chat turns, checkpoint-backed in-project edits and isolated shell commands can run without a card. Explicit ask and deny rules and protected-operation checks still apply."],
        ["Auto review.", "Low and medium risk requests pass review. After a high-risk denial the agent can request one more review or ask you."],
        ["Allow.", "Ordinary actions can proceed. Some protected actions may still need one-time approval."],
      ],
      pic: { k: "settings-permissions", alt: "Permissions settings showing auto and Allow, owner-away auto-skip at 0 (unlimited), and a redacted Recently denied entry" },
    },
    grid: {
      eyebrow: "In the app",
      title: "How approval scope varies by task",
      body: "Check the execution location and working directory for commands. Find recent permission decisions in Settings → Diagnostics.",
      cards: [
        {
          title: "Host terminal",
          body: "Choose how Ave asks in the chat bound to your workspace terminal. This choice is separate from the rules for shell commands in ordinary chat.",
          pic: { k: "terminal-live", alt: "A test rerun from the conversation bound to the terminal." },
          w: 3,
          inset: true,
        },
        {
          title: "Approving a browser action",
          body: "For a tab opened by your agent, check which site the card covers and how long the grant lasts.",
          pic: { k: "browser-approval", alt: "Example approval card for a click in an agent tab." },
          w: 3,
          inset: true,
        },
      ],
    },
    second: {
      eyebrow: "Verified installs",
      title: "Plugins follow the same rules",
      body: "Executable plugins run in separate processes. Ave checks requests it sends against the plugin’s declared domains, including redirects.",
      points: [
        ["Risk checks.", "Ave classifies the risk of every extension and MCP tool call."],
        ["Extension isolation.", "Enable it separately from shell isolation. Windows checks MXC at each startup when requested."],
      ],
      pic: { k: "install-plan", alt: "An install plan bound to the hash of the reviewed contents, with the time left before it expires" },
      flip: true,
    },
    facts: {
      title: "Shell isolation by system",
      items: [
        { title: "Windows", body: "Isolated commands run in MXC containers once the startup check confirms readiness. See Settings → Permissions for status." },
        { title: "macOS and Linux", body: "Ave uses Seatbelt on macOS and bubblewrap on Linux to isolate shells." },
        { title: "Host execution", body: "If requested isolation is unavailable, running on the host requires separate approval or a matching saved rule." },
      ],
    },
    faqTitle: "Questions",
    faqs: [
      { q: "What does Always allow remember?", a: "It remembers the displayed tool, target and scope for the duration you choose. MCP tool approval can cover every argument of that tool on the same server. Deny/ask rules and mandatory approvals still apply." },
      { q: "Who approves when I’m away or a routine runs?", a: "Unattended runs deny requests that need a person’s approval. If the app stays open while you’re away, cards wait according to your settings. Use Recently denied to retry eligible requests with a fresh approval." },
      { q: "Which paths are always blocked?", a: "App-owned credential stores are always blocked. Ordinary secret-file reads follow the mode and rules; writes follow ordinary project and checkpoint rules. Protected configuration paths need one-time approval in every mode." },
      { q: "Why am I seeing a saved approval again?", a: "The sandbox identifier changed. Ave asks once more when you next use a grant saved under the previous identifier." },
      { q: "Is the OS sandbox on by default?", a: "The shell isolation setting is on by default on macOS, Linux, and Windows. Ave keeps your explicit choice. Windows checks MXC readiness separately. Check support and the active isolation status in Settings → Permissions. Extension isolation is a separate opt-in setting." },
    ],
    next: {
      doc: "Permission modes, how a request is decided, allowed folders, isolation and diagnostic logs.",
      feature: "",
      download: "Getting Ave on macOS, Windows and Linux, and the first-launch steps.",
    },
  },
};

export function featurePage(locale: Locale, feature: Feature): FeaturePage {
  return (locale === "en" ? en : ko)[feature];
}
