import type { Locale } from "./i18n";

/**
 * The user guide. One template renders every page; each page is a list of
 * sections built from paragraphs, term lists, bullet lists, code and links
 * to other pages of the site.
 * Facts come from the app's docs and UI strings; when the app changes a
 * label, change it here too.
 */

export type Block =
  | { p: string }
  | { dl: [string, string][] }
  | { ul: string[] }
  | { code: string }
  /** A link to another page of this site, by its canonical (Korean, slashed) path. */
  | { link: { to: string; label: string } };

interface DocSection {
  id: string;
  h: string;
  blocks: Block[];
}

export interface DocPage {
  slug: string;
  title: string;
  summary: string;
  sections: DocSection[];
}

export const DOC_SLUGS = ["start", "models", "workbench", "permissions", "plugins", "marketplace", "automation", "data"] as const;
type DocSlug = (typeof DOC_SLUGS)[number];

const ko: Record<DocSlug, DocPage> = {
  start: {
    slug: "start",
    title: "설치와 첫 실행",
    summary: "지원하는 운영체제, 설치, 첫 대화까지.",
    sections: [
      {
        id: "platforms",
        h: "지원 환경",
        blocks: [
          { dl: [
            ["macOS", "Apple Silicon(arm64)만 지원합니다. Intel Mac은 지원하지 않습니다."],
            ["Windows", "Windows 10 이상, x64 설치 파일."],
            ["Linux", "x86_64 AppImage."],
          ] },
          { link: { to: "/download/", label: "운영체제별 설치 단계" } },
        ],
      },
      {
        id: "first-run",
        h: "처음 열면",
        blocks: [
          { p: "처음 실행할 때 Ave는 공식 마켓플레이스에서 회의와 로컬 인덱서 플러그인 설치를 시도합니다." },
          { p: "대화를 하려면 먼저 모델을 연결해야 합니다. 설정의 모델 탭에서 제공자를 추가하고 카드마다 저장한 뒤, 모델 선택에서 쓸 모델을 고르세요. 자세한 방법은 ‘모델과 로그인’에 있습니다." },
        ],
      },
      {
        id: "layout",
        h: "창 크기에 맞는 작업 화면",
        blocks: [
          { link: { to: "/docs/workbench/", label: "작업 화면에서 타일 배치 보기" } },
        ],
      },
      {
        id: "where",
        h: "데이터가 저장되는 곳",
        blocks: [
          { p: "Ave는 대부분의 데이터를 ~/.ave에 저장합니다. 저장 위치와 백업 방법은 데이터와 업데이트 문서를 참고하세요." },
        ],
      },
    ],
  },
  models: {
    slug: "models",
    title: "모델과 로그인",
    summary: "API 키, 직접 띄운 서버, 구독을 연결하는 방법.",
    sections: [
      {
        id: "providers",
        h: "제공자 추가",
        blocks: [
          { p: "설정 → 모델에서 제공자 추가를 누르고, 카드마다 값을 넣은 뒤 저장합니다. 모델 선택은 하나이고 제공자별로 묶여 보입니다. 모델 목록은 제공자에게서 받아 캐시에 두고, 실행할 때 한 번 또는 새로고침을 누를 때 갱신합니다." },
          { dl: [
            ["기본 제공", "OpenAI, Claude, Gemini, OpenRouter, 그리고 OpenAI 호환 엔드포인트(직접 띄운 서버 포함)"],
            ["마켓플레이스 패키지", "그 밖의 제공자는 마켓플레이스의 제공자(provider) 패키지로 추가합니다."],
          ] },
        ],
      },
      {
        id: "openai-login",
        h: "OpenAI 로그인",
        blocks: [
          { p: "OpenAI는 세 가지로 연결합니다. 브라우저에서 로그인, 디바이스 코드 사용, API 키 대화 사용. 로그인 주소와 토큰은 설정 화면에 나타나지 않습니다." },
        ],
      },
      {
        id: "subscriptions",
        h: "구독으로 연결",
        blocks: [
          { dl: [
            ["ChatGPT 요금제", "내가 설치한 codex CLI를 Ave 전용 격리 폴더에서 실행해 로그인합니다. Ave에는 codex CLI가 들어 있지 않으며, 찾지 못하면 설정에서 공식 설치 방법을 안내합니다."],
            ["Claude 구독", "Ave가 자동으로 찾은 공식 claude CLI를 실행합니다. 앱 전용 설정 폴더를 쓰고, OAuth 토큰을 읽거나 API 키를 재사용하지 않습니다. CLI 자체 도구는 꺼지고 Ave의 도구만 MCP 브리지로 쓰입니다. 이 경로에서는 모델 선택과 이미지 첨부가 없습니다."],
          ] },
          { p: "구독 자격 증명은 API 키가 되지 않고, 경로 사이에서 몰래 다른 경로로 넘어가지 않습니다." },
        ],
      },
      {
        id: "fallback",
        h: "대체 체인과 추론",
        blocks: [
          { p: "첫 모델 응답이나 압축 요약이 기록되기 전에는 폴백 체인의 모든 항목을 사용할 수 있습니다. 그 뒤에는 ‘대화 중에도 사용’을 켠 항목으로만 전환하며, 전환 알림을 표시할 수 있는 경우에만 적용됩니다. 업데이트 후 첫 설정 로드에서 기존 항목은 이 옵션이 켜지며, 새 항목은 기본으로 꺼져 있습니다. 추론을 지원하는 모델은 확장 사고 설정으로 추론 수준을 정합니다." },
          { p: "공급자의 전체 모델 목록에서 저장한 모델이 사라진 것으로 확인되면 해당 모델로 보내는 요청이 차단됩니다. 다른 모델을 선택해 계속할 수 있습니다." },
        ],
      },
    ],
  },
  workbench: {
    slug: "workbench",
    title: "작업 화면",
    summary: "칸, 입력창, 메시지 동작, 작업 패널, 사이드바.",
    sections: [
      {
        id: "tiles",
        h: "칸",
        blocks: [
          { p: "공간이 넉넉하면 타일이 최대 네 개 표시되고, 좁으면 활성 타일만 표시됩니다. 가려진 대화도 계속 진행됩니다. 사이드바에서 이미 열린 대화를 선택하면 해당 타일로 이동합니다." },
          { p: "넓은 캔버스에서는 ‘좌우로 분할’과 ‘위아래로 분할’ 중에서 고릅니다. 나눈 칸이 최소 크기보다 작아지는 방향은 고를 수 없게 표시되고, 둘 다 안 되면 이유를 보여 줍니다. 좁은 캔버스에서는 분할, 닫기, 최대화, 새 칸 열기를 제공하지 않습니다." },
          { p: "칸 머리에는 대화 제목과 고정, 내보내기(Markdown 또는 JSON), 가져오기, 그리고 패널 분할, 이 패널만 보기, 패널 닫기가 있습니다." },
        ],
      },
      {
        id: "composer",
        h: "입력창",
        blocks: [
          { dl: [
            ["Enter", "답변이 진행 중일 때 메시지를 대기열에 넣습니다."],
            ["⌘ / Ctrl + Enter", "진행 중인 턴을 멈추고 바로 보냅니다."],
          ] },
          { p: "대기했다 보낸 메시지와 끼어든 메시지에는 표시가 붙고, 사용자가 멈춘 답에는 ‘사용자가 중지함’이 남습니다." },
        ],
      },
      {
        id: "messages",
        h: "메시지 동작",
        blocks: [
          { p: "내 메시지에 마우스를 올리면 편집, 포크, 여기로 돌아가기가 나옵니다. 여기로 돌아가기는 그 메시지 뒤를 대화, 대기열, 디스크의 세션에서 모두 지우고 글을 입력창에 돌려놓습니다. 아직 답이 나오는 중일 때는 쓸 수 없습니다." },
          { p: "자동 압축이 켜져 있으면 모델의 한도에 가까워질 때 컨텍스트를 줄입니다. 에이전트의 질문은 해당 대화 타일에 표시됩니다." },
        ],
      },
      {
        id: "panel",
        h: "작업 패널",
        blocks: [
          { p: "파일, 미리보기, 브라우저, 터미널, 서브에이전트, 사이드 채팅이 칸 높이만큼의 카드 하나에 모입니다. 칸이 넓으면 대화 옆에 붙고, 좁으면 칸 안에서 대화 위에 뜹니다. 패널을 열어도 운영체제 창 크기는 바뀌지 않습니다." },
          { ul: [
            "브라우저 탭은 세션에서 다룬 웹 출처를 모으고, 요청한 것인지 결과로 받은 것인지 표시합니다.",
            "파일 탭은 세션의 파일과 그 파일에 한 일(읽음, 씀, 첨부, 도구)을 보여 줍니다.",
          ] },
        ],
      },
      {
        id: "sidebar",
        h: "사이드바",
        blocks: [
          { p: "접으면 아이콘 레일이 남습니다. 펼쳤을 때 공간이 충분하면 대화 영역을 밀고, 부족하면 그 위에 겹쳐집니다. 겹쳐진 사이드바는 Escape를 누르거나 바깥을 클릭해 접습니다." },
          { p: "채팅 목록에는 일반 대화, 루틴 실행, 작업 보드 실행, 그리고 시작한 대화 아래에 붙은 사이드 채팅이 함께 있습니다. 일반 대화 줄에서는 이름 바꾸기, 읽지 않음 표시, 읽음 표시, 보관, 공유, 복사, 삭제를 할 수 있습니다." },
          { p: "제목을 지정하지 않은 대화는 남아 있는 첫 사용자 메시지에서 이름을 가져옵니다. 작업 보드에서 작업을 삭제하면 Ave가 해당 작업의 단계 대화 정리를 시도합니다. 실행 중인 단계의 대화는 실행이 끝날 때까지 유지하며, 남은 정리는 다음 시작 시 다시 시도합니다." },
          { p: "답하는 중인 대화에는 표시가 붙고, 내가 보지 않는 곳에서 끝난 턴은 확인할 때까지 읽지 않음으로 남습니다. 프로젝트 탭에서는 프로젝트를 고정, 편집, 보관, 제거합니다." },
        ],
      },
    ],
  },
  permissions: {
    slug: "permissions",
    title: "권한과 보안",
    summary: "권한 모드, 리뷰어, 허용 디렉터리, 샌드박스, 진단 로그.",
    sections: [
      {
        id: "modes",
        h: "권한 모드",
        blocks: [
          { dl: [
            ["기본", "사용자가 보낸 대화 턴에서는 체크포인트로 복구할 수 있는 프로젝트 내부 편집과 격리 셸 명령을 승인 카드 없이 실행할 수 있습니다. 명시적 확인·거부 규칙과 보호 작업 검사는 계속 적용됩니다."],
            ["auto", "자동 검증을 사용합니다. 일반 확인 요청은 리뷰어가 먼저 판단하고, 낮음·중간은 허용하며 높음·오류·중단은 사람에게 묻습니다."],
            ["허용", "일반 요청을 허용합니다. 거부 규칙, 호스트 자격증명 저장소 차단, 보호 경로 등 강제 일회 확인은 유지합니다."],
          ] },
          { p: "업데이트하면 기존 ‘쓰기 허용’ 모드는 ‘기본’으로 통합됩니다. 루틴 턴에는 별도 승인 규칙이 적용됩니다. 승인할 사람이 없으면 기본 모드의 격리 셸은 검증된 읽기 전용 명령만 허용하며, 프로젝트 내부 편집에는 저장된 프로젝트 허용 규칙이 필요합니다. 읽기 전용 MCP 도구는 허용하고, 그 밖의 MCP 도구는 모드에 따라 확인하거나 검증하며 도구별로 승인을 기억할 수 있습니다." },
        ],
      },
      {
        id: "order",
        h: "판정 순서",
        blocks: [
          { ul: [
            "입장 차단과 거부 규칙을 먼저 적용합니다. 보호 경로, 위험 삭제, 프로젝트 탈출, 유출, 다른 주체의 요청은 매번 사람이 확인하며 승인을 기억하지 않습니다.",
            "호스트 셸과 샌드박스 권한 확대는 현재 권한 모드를 따릅니다. 직접 연 브라우저 탭과 터미널 자체 채팅의 명령에는 아래 선택이 적용됩니다.",
            "auto에서 연속 3회 또는 한 턴 20회 거부하면 남은 턴은 사람이 확인합니다.",
            "일반 헤드리스 auto 요청은 리뷰어가 먼저 판단하고 사람 확인이 필요하면 거부합니다. 사용자 소유 브라우저·호스트 터미널은 항상 거부하고 재시도하지 말라고 알립니다.",
          ] },
        ],
      },
      {
        id: "user-owned",
        h: "내 브라우저와 호스트 터미널",
        blocks: [
          { p: "처음 맡기는 동작에서 ‘이 세션 모두 허용’, ‘오토’, ‘모두 질문’을 고릅니다. 모두 질문이 기본이고, 카드를 닫으면 실행하지 않습니다. 모두 질문으로 현재 동작을 확인해도 다음 동작은 다시 묻습니다." },
          { p: "오토는 사용자 요청과 현재 작업 단계에 맞는 동작인지, 대상 탭·페이지나 명령이 맞고 요청하지 않은 일이 섞이지 않았는지만 확인합니다. 일반 위험도 검증이 아니며, 오류·의도 부족·불확실성은 일반 카드로 확인합니다." },
          { p: "직접 연 탭과 터미널 자체 채팅의 명령에 대해 해당 대화에서 Ave가 언제 물을지 정할 수 있습니다. 무인 실행에서는 이 기능을 사용할 수 없습니다. 거부 규칙은 계속 적용됩니다. 직접 입력한 명령은 호스트 셸에서 실행됩니다." },
        ],
      },
      {
        id: "approve",
        h: "승인",
        blocks: [
          { p: "자리를 비웠을 때 승인 카드를 얼마나 기다리게 할지 설정 → 권한에서 정할 수 있습니다. 최근 거부된 요청에서 다시 시도할 수 있는 항목을 골라 새 승인을 요청하세요." },
          { p: "거부 규칙은 허용보다 우선합니다. 저장한 MCP 승인은 해당 도구 전체에 적용됩니다. 에이전트 브라우저에서 특정 사이트를 허용하면 사용자가 참여 중인 같은 대화에서 동일 출처의 웹 가져오기에도 그 권한을 사용할 수 있습니다. 모든 사이트 허용은 브라우저에만 적용됩니다." },
          { p: "백그라운드에서 모델이나 보조 프로그램을 사용하는 익스텐션은 설치별로 승인을 받습니다. 제거한 뒤 다시 설치하면 다시 묻습니다." },
        ],
      },
      {
        id: "directories",
        h: "허용 디렉터리와 민감한 경로",
        blocks: [
          { p: "허용 디렉터리는 프로젝트 루트, ~/.ave, 전용 임시 폴더, 시스템 임시 폴더(macOS와 Linux는 /tmp 포함)에서 시작하고, 설정의 permissions.additionalDirectories 로 넓힙니다. 그 밖에 접근하면 따로 승인을 받습니다." },
          { p: "일반 비밀 파일 읽기는 모드와 규칙에 따라 확인하고, 쓰기는 일반 파일 변경 규칙을 따릅니다. 호스트 암호화 키·자격증명 DB·쿠키와 토큰 저장소는 모든 모드에서 차단합니다." },
          { p: "사용자와 관리자가 각각 policy.json 을 둘 수 있고, 올바른 관리자 정책이 있으면 사용자가 그 항목을 바꿀 수 없습니다." },
        ],
      },
      {
        id: "sandbox",
        h: "OS 샌드박스",
        blocks: [
          { p: "에이전트 셸 격리 설정은 macOS, Linux, Windows에서 기본으로 켜집니다. 사용자가 직접 선택한 값은 유지됩니다. 실제 적용 상태는 설정 → 권한에서 확인할 수 있습니다. 익스텐션 격리는 별도로 켤 수 있습니다." },
          { dl: [
            ["Linux", "격리 검사를 통과하면 Bubblewrap을 사용합니다."],
            ["Windows", "셸 격리가 켜져 있으면 시작 검사에서 MXC가 준비된 것으로 확인된 뒤 격리 셸이 실행됩니다. 검사 상태는 설정 → 권한에서 확인할 수 있습니다."],
          ] },
          { p: "상위 저장소 포함은 기본으로 켜집니다. 자체 저장소가 없는 프로젝트에서 Windows와 macOS의 격리 셸은 상위 Git 작업 트리를 읽고 허용된 Git 메타데이터를 쓸 수 있습니다. 권한 설정에서 이 접근을 끌 수 있습니다." },
          { p: "Windows MXC 셸의 프록시 연결은 Ave를 거치고, DNS는 Windows 호스트의 이름 확인 서비스를 사용합니다. 시작 검사에서 직접 IP 통신의 차단 여부를 확인하지 못할 수 있으며 컨테이너로 들어오는 연결의 차단도 확인되지 않았습니다." },
          { p: "이전 Windows 샌드박스 런타임과 계정 설정 기능은 제거됐습니다. Ave 0.16.0의 Windows 설치 프로그램은 샌드박스 계정을 만들지 않습니다. 0.15.0 등 이전 설치가 남긴 계정이나 기타 샌드박스 상태는 업데이트하거나 새 버전을 제거한 뒤에도 남을 수 있습니다." },
        ],
      },
      {
        id: "audit",
        h: "진단 로그",
        blocks: [
          { p: "권한 결정은 앱 로그에 기록됩니다. 최근 로그는 설정 → 진단에서 확인할 수 있습니다. 일반 대화 완료 로그에는 모델이 내장 카탈로그에 있고 모델 이름이 민감 정보 검사를 통과한 경우에만 모델 이름이 표시됩니다." },
        ],
      },
    ],
  },
  plugins: {
    slug: "plugins",
    title: "플러그인 설치와 격리",
    summary: "플러그인이 하는 일, 설치, 격리, 기본 플러그인.",
    sections: [
      {
        id: "what",
        h: "플러그인이란",
        blocks: [
          { p: "플러그인은 plugin.json 매니페스트가 있는 패키지입니다. 도구(MCP와 같은 모양), 화면 패널, 설정, 알림, 스킬, 이벤트를 선언합니다. 실행 방식은 둘 중 하나입니다." },
          { dl: [
            ["entry", "JavaScript 모듈입니다."],
            ["process", "익스텐션 격리가 작동해야 하며 Windows에서는 사용할 수 없습니다."],
          ] },
          { p: "Ave 0.16.0은 호스트 프로토콜 5를 사용합니다. 기기 코드 인증처럼 0.16.0에서 추가된 기능을 사용하는 플러그인은 최소 앱 버전 0.16.0을 선언합니다. 0.15.0의 기능만 사용한다면 기존 최소 버전을 유지할 수 있습니다." },
        ],
      },
      {
        id: "install",
        h: "설치",
        blocks: [
          { p: "마켓플레이스 탭이나 링크로 설치합니다. 링크는 확인 화면만 열고, 설치는 내가 확인한 다음에 일어납니다." },
          { p: "Windows에서는 확인 가능한 기존 MCP 설치를 한 번 이전합니다. 확인할 수 없는 설치나 자격 증명은 복구용으로 보존하고 실행에 사용하지 않습니다. 마켓플레이스에서 확인되지 않은 일부 공급자·메시징 패키지에 복구 항목이 표시되면 검토 후 다시 설치하거나 제거하세요." },
          { code: "ave://install/<kind>/<name>@<source>\nave://uninstall/<kind>/<name>@<source>\nave://marketplace/add?url=<repository>" },
          { p: "개발 중인 플러그인은 패키징하지 않은 빌드를 AVE_DEV=1 로 실행한 뒤 설정 → 확장 설정 → 개발자 도구 → 로컬 폴더에서 설치로 올립니다." },
        ],
      },
      {
        id: "isolation",
        h: "격리와 네트워크",
        blocks: [
          { ul: [
            "실행형 플러그인은 별도 프로세스에서 실행됩니다. 권한 설정에서 익스텐션 격리를 별도로 켤 수 있습니다.",
            "익스텐션과 MCP 도구 호출에는 호스트의 위험 분류가 항상 적용되며, 플러그인이 위험도를 낮출 수 없습니다.",
            "플러그인이 Ave를 통해 요청을 보낼 때는 선언한 도메인에만 접속할 수 있습니다. Ave는 리다이렉트도 검사합니다.",
            "하나가 시작에 실패해도 나머지 플러그인은 계속 일하고, 실패한 플러그인을 부르면 실제 이유를 돌려줍니다.",
          ] },
        ],
      },
      {
        id: "default",
        h: "기본 플러그인",
        blocks: [
          { dl: [
            ["로컬 인덱서", "색인된 문서를 키워드와 의미로 검색합니다."],
            ["회의", "허락을 받고 오디오를 녹음한 뒤 회의를 받아쓰고 요약합니다."],
          ] },
        ],
      },
      {
        id: "alerts",
        h: "알림과 제안",
        blocks: [
          { p: "플러그인이 선언한 알림 종류는 설치할 때 플러그인이 정한 기본값으로 켜지거나 꺼지고, 종류마다 끌 수 있으며, 재알림 간격과 횟수 제한이 있습니다. 카드나 OS 알림으로 나타납니다. host:overlay 권한이 있는 플러그인은 대화를 제안할 수 있지만, 제안은 내가 받아들일 때까지 시작되지 않습니다." },
        ],
      },
    ],
  },
  marketplace: {
    slug: "marketplace",
    title: "마켓플레이스",
    summary: "git 저장소 마켓플레이스, 소스, 무결성, 업데이트, 회수.",
    sections: [
      {
        id: "repo",
        h: "git 저장소 하나",
        blocks: [
          { p: "마켓플레이스는 marketplace.json(schemaVersion 2)이 있는 Git 저장소입니다. 플러그인, 에이전트 플러그인, MCP 서버, 스킬, 에이전트, 테마, 글꼴, 언어, 모델 제공자와 메시징 연결을 제공할 수 있습니다." },
        ],
      },
      {
        id: "sources",
        h: "소스",
        blocks: [
          { dl: [
            ["공식", "Ave에 들어 있는 소스입니다. 호스트 비밀 값 권한을 받을 수 있는 유일한 소스입니다."],
            ["관리", "기기 정책 파일의 marketplaces.additional 로 조직이 추가합니다."],
            ["사용자 지정", "설정 → 마켓플레이스 → 추가."],
            ["직접 설치", "Git URL이나 로컬 폴더에서 개별 패키지를 설치합니다."],
          ] },
        ],
      },
      {
        id: "integrity",
        h: "무결성",
        blocks: [
          { p: "Ave는 설치할 패키지가 검토한 버전과 일치하는지 확인합니다." },
          { p: "평문 http 주소나 내부망 주소는 한 번 확인을 받고, 메타데이터 주소처럼 위험한 주소는 언제나 거부합니다." },
        ],
      },
      {
        id: "updates",
        h: "업데이트",
        blocks: [
          { p: "자동 업데이트가 켜져 있으면 사용 중인 패키지의 조건을 충족한 업데이트가 대화가 쉬는 동안 적용될 수 있습니다. 일반 업데이트에서 권한, MCP 서버 또는 훅에 대한 동의 사항이 바뀌면 검토가 필요합니다. 조직에서 필수로 지정한 패키지는 조건을 충족하면 자동 업데이트 설정과 관계없이 설치를 시도합니다." },
          { p: "게시자는 버전을 철회하거나 일부 설치에 먼저 배포할 수 있습니다." },
        ],
      },
      {
        id: "revocations",
        h: "회수",
        blocks: [
          { p: "마켓플레이스는 특정 버전을 비활성화하거나 제거할 수 있습니다. 회수는 해당 출처에서 설치한 패키지에만 적용됩니다." },
        ],
      },
      {
        id: "orgs",
        h: "조직에서 쓰기",
        blocks: [
          { p: "정책 파일로 허용·차단 목록, 기본 설치(defaultInstalls), 필수 설치(requiredInstalls)를 정합니다. 필수 설치 패키지는 지우거나 끌 수 없습니다." },
        ],
      },
    ],
  },
  automation: {
    slug: "automation",
    title: "루틴과 에이전트",
    summary: "루틴, 서브에이전트, 스킬, MCP, 훅, 기억, 원격 대화.",
    sections: [
      {
        id: "routines",
        h: "루틴",
        blocks: [
          { p: "루틴은 일정에 맞춰, 또는 앱을 끌 때 실행됩니다. 반복은 한 번, 매일, 매주, 매월, 일정 간격, cron 식 중에서 고릅니다." },
          { ul: [
            "예약된 대화 루틴은 기존 프로젝트 채팅을 사용하거나 첫 실행 때 새 채팅을 엽니다.",
            "루틴마다 쓸 수 있는 플러그인과 폴더를 정합니다.",
            "사람이 필요한 요청은 거부하고 재시도를 막습니다. 최근 거부에서 복원 가능한 요청만 새 승인 카드로 다시 실행할 수 있습니다.",
            "필요한 플러그인이 없으면 실행을 건너뛰거나 확인이 필요하다고 표시합니다.",
          ] },
        ],
      },
      {
        id: "subagents",
        h: "서브에이전트와 사이드 채팅",
        blocks: [
          { p: "에이전트는 하위 에이전트를 한 단계 깊이까지 띄웁니다. 하위 에이전트는 작업 패널의 서브에이전트 탭에 보입니다." },
          { p: "사이드 채팅은 작업 패널 탭에서 여는 별도 대화이며, 사이드바에서 상위 대화 아래에 표시됩니다." },
        ],
      },
      {
        id: "skills",
        h: "스킬",
        blocks: [
          { p: "Ave는 필요한 스킬을 불러오며, 아직 승인되지 않은 콘텐츠에 승인이 필요한 경우 요청합니다. 사용자 스킬은 기본적으로 ~/.ave/skills에 둘 수 있습니다." },
        ],
      },
      {
        id: "mcp",
        h: "MCP",
        blocks: [
          { p: "MCP 서버를 연결하고, Claude Desktop 설정을 가져올 수 있습니다. ui:// 카드를 쓰는 MCP 앱은 대화 안에 대화형 카드로 나타납니다. MCP 도구와 플러그인 도구는 같은 권한 경로를 지납니다." },
        ],
      },
      {
        id: "hooks",
        h: "훅",
        blocks: [
          { p: "에이전트 플러그인은 지원되는 MCP 서버, 훅, 루틴 템플릿을 제공할 수 있습니다." },
          { p: "pre-*.sh 는 PreToolUse, post-*.sh 는 PostToolUse, perm-*.sh 는 PermissionRequest 에 연결되는 셸 스크립트입니다. 그 밖의 이벤트는 신뢰 확인을 거친 hooks.json 설정으로만 연결합니다. 사용자 훅과 프로젝트 훅은 현재 정의가 승인되어 있어야 하며, 프로젝트 훅에는 프로젝트 신뢰도 필요합니다." },
          { code: "PreToolUse  PostToolUse  PostToolUseFailure\nPermissionRequest  PermissionDenied\nUserPromptSubmit  SessionStart  Stop\nPreCompact  PostCompact" },
        ],
      },
      {
        id: "memory",
        h: "기억과 원격 대화",
        blocks: [
          { p: "기억은 호스트가 프로젝트별로 관리하고, 프로젝트의 AGENTS.md 를 합쳐 읽습니다. 이전 agents.custom.md의 지침을 계속 쓰려면 Ave 홈 AGENTS.md의 관리 블록 바깥으로 직접 복사하세요." },
          { p: "텔레그램 브리지는 개인 대화방 하나를 Ave의 대화 하나에 연결합니다. 기본값은 꺼짐이고, 설정 → 연결 → 원격 표면에서 켭니다." },
        ],
      },
    ],
  },
  data: {
    slug: "data",
    title: "데이터와 업데이트",
    summary: "~/.ave 구성, 앱 업데이트, Windows에서 앱 제거, 자동으로 열리는 연결.",
    sections: [
      {
        id: "layout",
        h: "~/.ave",
        blocks: [
          { p: "Ave는 데이터 디렉터리의 하위 폴더에 기능별 파일을 저장합니다. 앱 환경설정은 앱 프로필에 따로 저장합니다." },
          { dl: [
            ["settings.json", "허용 폴더 등 권한 설정. 앱 설정은 앱 프로필의 ave-settings.json에 저장됩니다."],
            ["secrets/", "비밀 값"],
            ["plugins/", "설치한 플러그인과 registry.json"],
            ["skills/", "스킬과 승인 기록"],
            ["sessions/", "대화 세션"],
          ] },
          { p: "위치는 AVE_HOME 환경 변수로 바꿀 수 있습니다." },
        ],
      },
      {
        id: "updates",
        h: "앱 업데이트",
        blocks: [
          { p: "Ave는 새 버전을 확인합니다. 다운로드를 선택한 뒤 설치와 재시작을 확인하세요. 특정 버전은 건너뛸 수 있습니다. 플러그인 설치가 끝난 뒤 앱을 업데이트할 수 있습니다." },
          { p: "서명되지 않은 Mac 빌드는 수동으로 업데이트합니다. Ave가 웹사이트를 열면 새 DMG를 받아 응용 프로그램 폴더의 Ave를 교체하세요." },
          { link: { to: "/download/", label: "운영체제별 설치 단계" } },
        ],
      },
      {
        id: "unsigned",
        h: "Windows에서 제거하기",
        blocks: [
          { p: "Windows에서 Ave를 제거해도 대화, 설정, 기타 사용자 데이터는 남습니다. 이 파일을 직접 지우기 전에 백업하세요." },
        ],
      },
      {
        id: "outbound",
        h: "앱이 스스로 여는 외부 연결",
        blocks: [
          { p: "내가 연결한 제공자, 플러그인, 서버 말고도 앱이 스스로 여는 연결이 몇 가지 있습니다. 업데이트 확인, 이 사이트의 서비스 문서, 그리고 기본으로 켜져 있는 모델 카탈로그 갱신입니다. 이 고정된 출처들은 플러그인에게 추가 접근을 주지 않습니다." },
          { p: "모델 카탈로그 갱신은 컨텍스트 창과 출력 한도 정보를 models.dev 에서 받습니다. 공급자 응답과 사용자 설정도 실제 한도를 정합니다. 사용량의 비용 계산은 기존 단가표와 사용자 단가 설정을 따릅니다." },
          { dl: [
            ["접속 대상", "공개 문서 https://models.dev/api.json 만 요청합니다. 일반 앱은 실행할 때와 매시간 확인하되 하루에 많아야 한 번 요청하고, 실패한 시도도 이 간격에 들어갑니다. 헤드리스 실행은 갱신 요청을 보내지 않습니다."],
            ["보내는 것", "계정, API 키, 세션 인증, 쿠키, 프롬프트, 파일, 대화는 보내지 않습니다. 서버는 IP 주소와 사용자 에이전트, 언어 헤더 같은 일반 전송 헤더를 볼 수 있습니다."],
            ["검사 방식", "내부 주소를 거부하며 리다이렉트는 거부합니다. 압축을 푼 본문은 16 MB로 제한합니다. 유효하지 않은 다운로드는 쓰던 카탈로그를 그대로 둡니다."],
            ["캐시", "검증한 사본은 기기에 최대 다섯 개까지 저장됩니다. 고정한 카탈로그를 사용할 수 없으면 Ave가 시작되지 않습니다."],
            ["끄는 방법", "설정 → 모델 → 모델 카탈로그에서 ‘카탈로그 매일 갱신’을 끕니다. 관리자는 시스템 정책 파일에 { \"modelCatalog\": { \"refresh\": \"off\" } } 를 두어 끌 수 있고, 정책 파일이 손상되거나 읽히지 않아도 갱신은 꺼집니다. 실행 스크립트에서 AVE_MODEL_CATALOG 를 bundled, 보관 중인 사본의 sha256, 또는 카탈로그 파일의 절대 경로로 고정해도 꺼집니다."],
          ] },
        ],
      },
      {
        id: "service",
        h: "앱이 이 사이트에서 읽는 것",
        blocks: [
          { p: "Ave는 이 사이트의 /.well-known/ave-service.json 을 읽어 공지가 있는지, 서비스 주소가 옮겨졌는지를 확인합니다. 공지는 /announcements/v1.json 에 있습니다." },
        ],
      },
    ],
  },
};

const en: Record<DocSlug, DocPage> = {
  start: {
    slug: "start",
    title: "Install and first run",
    summary: "Supported systems, installing, and your first conversation.",
    sections: [
      {
        id: "platforms",
        h: "Supported systems",
        blocks: [
          { dl: [
            ["macOS", "Apple Silicon (arm64) only. Intel Macs are not supported."],
            ["Windows", "Windows 10 or later, x64 installer."],
            ["Linux", "x86_64 AppImage."],
          ] },
          { link: { to: "/download/", label: "Install steps for each system" } },
        ],
      },
      {
        id: "first-run",
        h: "On first launch",
        blocks: [
          { p: "On first launch, Ave tries to install the Meeting and Local Indexer plugins from the official marketplace." },
          { p: "Before you can chat, connect a model. In Settings → Model, add a provider, save each card, then pick a model in the model chooser. Models and sign-in has the details." },
        ],
      },
      {
        id: "layout",
        h: "A workspace that fits the window",
        blocks: [
          { link: { to: "/docs/workbench/", label: "See tile layout in the workbench guide" } },
        ],
      },
      {
        id: "where",
        h: "Where your data lives",
        blocks: [
          { p: "Ave stores most of its data in ~/.ave. See Data and updates for locations and backups." },
        ],
      },
    ],
  },
  models: {
    slug: "models",
    title: "Models and sign-in",
    summary: "Connect an API key, a server you run, or a subscription.",
    sections: [
      {
        id: "providers",
        h: "Adding a provider",
        blocks: [
          { p: "In Settings → Model, choose Add provider, fill in each card and save it. There is one model chooser, grouped by provider. The model list is fetched from the provider, cached, and refreshed once per run or when you press refresh." },
          { dl: [
            ["Built in", "OpenAI, Claude, Gemini, OpenRouter, and any OpenAI-compatible endpoint, including one you run yourself"],
            ["Marketplace packages", "Other providers are added as provider packages from a marketplace."],
          ] },
        ],
      },
      {
        id: "openai-login",
        h: "Signing in to OpenAI",
        blocks: [
          { p: "OpenAI offers three ways in: Sign in in browser, Use device code, and Use API-key chat. Sign-in URLs and tokens never appear on the settings page." },
        ],
      },
      {
        id: "subscriptions",
        h: "Using a subscription",
        blocks: [
          { dl: [
            ["ChatGPT plan", "Sign in through the codex CLI you installed, run in an Ave-only isolated folder. Ave does not ship the CLI; if it is not found, Settings shows the official install methods."],
            ["Claude subscription", "Ave launches the official claude CLI Ave discovers automatically. It uses an app-owned config folder and never reads OAuth tokens or reuses API keys. The CLI’s own tools are off; only Ave’s tools are offered, through its MCP bridge. This route has no model choice and no image attachments."],
          ] },
          { p: "Subscription credentials never become API keys, and there is no silent fallback from one route to another." },
        ],
      },
      {
        id: "fallback",
        h: "Fallback and reasoning",
        blocks: [
          { p: "Before the first model response or compaction summary is recorded, all configured fallback entries are eligible. After that, a switch requires an entry with Use mid-conversation enabled and a place to show the notice. The first settings load after upgrade enables it on existing entries. New entries start with it off. For models that reason, Extended Thinking sets the reasoning level." },
          { p: "When a complete provider listing confirms that a saved model is gone, Ave blocks requests to it. Select another model to continue." },
        ],
      },
    ],
  },
  workbench: {
    slug: "workbench",
    title: "The workbench",
    summary: "Tiles, the composer, message actions, the work panel and the sidebar.",
    sections: [
      {
        id: "tiles",
        h: "Tiles",
        blocks: [
          { p: "The canvas shows up to four tiles when there is room and the focused tile when narrow. Conversations keep running while hidden. Selecting an open conversation in the sidebar focuses its existing tile." },
          { p: "On a wide canvas, splitting offers Side by side or Top and bottom. A direction that would make a tile too small is shown as unavailable, and if neither fits, Ave says why. A narrow canvas disables split, close, maximize and new-pane controls." },
          { p: "A tile’s header carries the conversation title, then pin, export (Markdown or JSON) and import, then Split pane, Show only this pane and Close pane." },
        ],
      },
      {
        id: "composer",
        h: "The composer",
        blocks: [
          { dl: [
            ["Enter", "Queues your message during a reply."],
            ["⌘ / Ctrl + Enter", "Stops the running turn and sends now."],
          ] },
          { p: "Queued and interrupting messages are labelled in the transcript, and an answer you stopped keeps a “stopped by user” badge." },
        ],
      },
      {
        id: "messages",
        h: "Message actions",
        blocks: [
          { p: "Hover your own message for Edit, Fork and Return here. Return here removes everything after that message, from the transcript, the queue and the session on disk, and puts its text back in the composer. It is offered only when no turn is still producing output." },
          { p: "With automatic compaction enabled, Ave shortens context as it nears the model’s limit. The agent asks questions in the conversation’s tile." },
        ],
      },
      {
        id: "panel",
        h: "The work panel",
        blocks: [
          { p: "Files, Preview, Browser, Terminal, Sub-agents and Side chat share one card that stands the full height of its tile, docked beside the transcript when there’s room and floating over it inside the tile when there isn’t. Opening a panel never changes the OS window size." },
          { ul: [
            "The Browser tab lists the session’s web sources and marks each as requested or returned in a result.",
            "The Files tab lists the session’s files with what was done to each: read, written, attached or tool.",
          ] },
        ],
      },
      {
        id: "sidebar",
        h: "The sidebar",
        blocks: [
          { p: "Collapsing leaves an icon rail. An expanded sidebar pushes the canvas when there is room and overlays it when there is not. Press Escape or click outside to collapse the overlay." },
          { p: "The Chats list holds main conversations, routine runs, work-board runs, and side chats nested under the conversation they came from. Main conversation rows offer rename, mark unread, mark read, archive, share, copy and delete." },
          { p: "A conversation without a saved title takes its name from the first remaining user message. When you delete a Work Board task, Ave attempts to clean up its stage conversations. Conversations owned by a live stage stay until the run ends. Ave retries unfinished cleanup at the next startup." },
          { p: "A conversation that is responding shows it, and a turn that finishes where you aren’t looking stays unread until you look. The Projects tab pins, edits, archives and removes projects." },
        ],
      },
    ],
  },
  permissions: {
    slug: "permissions",
    title: "Permissions and security",
    summary: "Permission modes, the reviewer, allowed folders, isolation and diagnostic logs.",
    sections: [
      {
        id: "modes",
        h: "Permission modes",
        blocks: [
          { dl: [
            ["Default", "In user-sent chat turns, checkpoint-backed in-project edits and isolated shell commands can run without a card. Explicit ask and deny rules and protected-operation checks still apply."],
            ["auto", "Uses automatic review. Ordinary requests that would ask go to the reviewer: low and medium allow; high, error or abort asks a person."],
            ["Allow", "Allows ordinary requests. Deny rules, host credential-store blocks and mandatory one-shot approvals remain in force."],
          ] },
          { p: "The previous Allow writes mode is combined with Default on upgrade. Routine turns follow separate approval rules. Without a live approver, Default allows only verified read-only commands in isolated shells and requires a saved project grant for in-project edits. Read-only MCP tools are allowed; other MCP tools ask or review according to the mode and can remember approval per tool." },
        ],
      },
      {
        id: "order",
        h: "How a request is decided",
        blocks: [
          { ul: [
            "Admission blocks and deny rules run first. Protected paths, critical deletion, escape, exfiltration and other-principal requests require fresh one-shot human approval, without memory.",
            "Host shells and sandbox escalation follow your permission mode. Tabs you opened and commands in a terminal’s own chat use the choices below.",
            "In auto, three consecutive or twenty total denials in a turn send the rest of that turn to a person.",
            "Ordinary headless auto reviews first and denies human fallback. User-owned browser and host-terminal actions always deny with no-retry guidance.",
          ] },
        ],
      },
      {
        id: "user-owned",
        h: "Your browser and host terminal",
        blocks: [
          { p: "The first eligible action offers Allow all this session, Auto, or Ask every time. Ask every time is the default; closing the card does not execute. Confirming the current action with Ask every time keeps later actions on individual cards." },
          { p: "Auto checks only whether the action follows your request and current task step, targets the intended tab/page or command, and adds no unrequested steps. It is not general risk review. Errors, missing intent or uncertainty fall back to a normal card." },
          { p: "For tabs you opened and commands in a terminal’s own chat, choose how Ave asks during that conversation. Unattended runs cannot use these surfaces. Deny rules still apply. Commands you type yourself run in the host shell." },
        ],
      },
      {
        id: "approve",
        h: "Approving",
        blocks: [
          { p: "In Settings → Permissions, set how long approval cards wait while you’re away. Use Recently denied to retry eligible requests with a fresh approval." },
          { p: "Deny rules take precedence. A saved MCP approval applies to the whole tool. An agent-browser grant for a specific site can cover fetches to the exact same origin in the same attended conversation. The any-site grant applies only to the browser." },
          { p: "Extensions that use a model or helper program in the background ask for approval per installation. Ave asks again if you uninstall and reinstall the extension." },
        ],
      },
      {
        id: "directories",
        h: "Allowed folders and sensitive paths",
        blocks: [
          { p: "Allowed folders start with the project root, ~/.ave, a private scratch folder and the system temporary folder (plus /tmp on macOS and Linux), and grow through permissions.additionalDirectories in settings. Anything outside them asks separately." },
          { p: "Ordinary secret reads follow mode and rules; secret writes follow normal file-write rules. Host encryption keys, credential databases and cookie/token stores remain blocked in every mode." },
          { p: "Users and administrators can each keep a policy.json. A valid administrator policy locks the settings it covers." },
        ],
      },
      {
        id: "sandbox",
        h: "The OS sandbox",
        blocks: [
          { p: "The agent shell isolation setting is on by default on macOS, Linux, and Windows. Ave keeps your explicit choice. Check the active isolation status in Settings → Permissions. Extension isolation is a separate opt-in setting." },
          { dl: [
            ["Linux", "Uses Bubblewrap when its isolation checks pass."],
            ["Windows", "With shell isolation enabled, isolated shells use MXC once the startup check confirms it is ready. Check the status in Settings → Permissions."],
          ] },
          { p: "Include enclosing repository is on by default. For projects without their own repository, isolated shells on Windows and macOS can read the enclosing Git worktree and write allowed Git metadata. You can disable this access in Permissions." },
          { p: "Proxied connections from Windows MXC shells go through Ave, and DNS uses the Windows host resolver. Startup measurements can leave direct IP blocking unknown. Inbound blocking is also unverified." },
          { p: "The legacy Windows sandbox runtime and account setup have been removed. The Ave 0.16.0 Windows installer creates no sandbox accounts. Accounts and other sandbox state created by earlier installers, including 0.15.0, may remain after upgrading or uninstalling the new version." },
        ],
      },
      {
        id: "audit",
        h: "Diagnostic logs",
        blocks: [
          { p: "Ave records permission decisions in the app log. Recent entries are available under Settings → Diagnostics. Main-chat completion logs name a model only when it is in the bundled catalog and its name passes the sensitive-data check." },
        ],
      },
    ],
  },
  plugins: {
    slug: "plugins",
    title: "Installing and isolating plugins",
    summary: "What plugins do, installing them, isolation, and the default plugins.",
    sections: [
      {
        id: "what",
        h: "What a plugin is",
        blocks: [
          { p: "A plugin is a package with a plugin.json manifest. It declares tools (shaped like MCP tools), UI panels, settings, alerts, skills and events, and runs in one of two ways." },
          { dl: [
            ["entry", "A JavaScript module."],
            ["process", "Requires working extension isolation and is unavailable on Windows."],
          ] },
          { p: "Ave 0.16.0 serves host protocol 5. Extensions using features added in 0.16.0, such as device-code authentication, declare minimum app version 0.16.0. Extensions using only the 0.15.0 feature set may keep their earlier minimum." },
        ],
      },
      {
        id: "install",
        h: "Installing",
        blocks: [
          { p: "Install from the Marketplace tab or from a link. A link only opens a confirmation screen; nothing installs until you confirm." },
          { p: "On Windows, verified legacy MCP installations migrate once. Ave keeps installations or credentials it cannot verify for recovery and withholds them from use. If Marketplace shows a recovery entry for an unverifiable provider or messaging package, review it and choose reinstall or remove." },
          { code: "ave://install/<kind>/<name>@<source>\nave://uninstall/<kind>/<name>@<source>\nave://marketplace/add?url=<repository>" },
          { p: "For a plugin you are building, run an unpackaged build with AVE_DEV=1 and choose Settings → Extension Settings → Developer tools → Install from local folder." },
        ],
      },
      {
        id: "isolation",
        h: "Isolation and network",
        blocks: [
          { ul: [
            "Executable plugins run in separate processes. Turn on extension isolation separately in Permissions.",
            "Host risk classification always applies to extension and MCP tool calls. Plugins cannot lower the resulting risk.",
            "For requests made through Ave, plugins can contact only their declared domains. Ave checks redirects.",
            "If one plugin fails to start, the others keep working, and calls to the failed one return the real reason.",
          ] },
        ],
      },
      {
        id: "default",
        h: "Default plugins",
        blocks: [
          { dl: [
            ["Local Indexer", "Searches your indexed documents by keyword and meaning."],
            ["Meeting", "Records audio with your permission, then transcribes and summarizes the meeting."],
          ] },
        ],
      },
      {
        id: "alerts",
        h: "Alerts and suggestions",
        blocks: [
          { p: "Each alert kind a plugin declares starts on or off at install as the plugin chooses, and you can switch each kind off; alerts keep to cooldowns and rate limits and arrive as cards or OS notifications. A plugin with the host:overlay capability can suggest a conversation, but it does not start until you accept it." },
        ],
      },
    ],
  },
  marketplace: {
    slug: "marketplace",
    title: "Marketplace",
    summary: "Git marketplaces, sources, integrity, updates and recalls.",
    sections: [
      {
        id: "repo",
        h: "One git repository",
        blocks: [
          { p: "A marketplace is a Git repository with a marketplace.json (schemaVersion 2). It can carry plugins, agent plugins, MCP servers, skills, agents, themes, fonts, languages, model providers and messaging connections." },
        ],
      },
      {
        id: "sources",
        h: "Sources",
        blocks: [
          { dl: [
            ["Official", "Built into Ave. The only source whose plugins can be granted host secrets."],
            ["Managed", "Added by an organisation through marketplaces.additional in the machine policy file."],
            ["Custom", "Settings → Marketplace → Add."],
            ["Direct install", "Install an individual package from a Git URL or local folder."],
          ] },
        ],
      },
      {
        id: "integrity",
        h: "Integrity",
        blocks: [
          { p: "Ave verifies the package against the version you reviewed." },
          { p: "Plain http and internal-network addresses ask once; metadata and other unsafe addresses are always refused." },
        ],
      },
      {
        id: "updates",
        h: "Updates",
        blocks: [
          { p: "With automatic updates enabled, eligible updates for enabled packages can apply while conversations are idle. Ordinary updates that change consent for permissions, MCP servers or hooks require review. Ave attempts eligible policy-required installations regardless of the automatic update setting." },
          { p: "A publisher can withdraw a version or release it to some installs first." },
        ],
      },
      {
        id: "revocations",
        h: "Recalls",
        blocks: [
          { p: "A marketplace can disable or uninstall a specific version. A recall applies only to installs from that source." },
        ],
      },
      {
        id: "orgs",
        h: "For organisations",
        blocks: [
          { p: "A policy file sets allow and block lists, default installs (defaultInstalls) and required installs (requiredInstalls). A required package cannot be uninstalled or disabled." },
        ],
      },
    ],
  },
  automation: {
    slug: "automation",
    title: "Routines and agents",
    summary: "Routines, sub-agents, skills, MCP, hooks, memory and remote chat.",
    sections: [
      {
        id: "routines",
        h: "Routines",
        blocks: [
          { p: "Routines run on a schedule or when the app shuts down. Repeat once, daily, weekly, monthly, on an interval, or on a cron expression." },
          { ul: [
            "A scheduled conversation routine uses an existing project chat or creates one on its first run.",
            "Each routine has its own list of allowed plugins and folders.",
            "Requests needing a person are denied with no-retry guidance. Recently denied lets you rerun safely reconstructable calls with a fresh approval card.",
            "If a plugin it needs is missing, the run is skipped or marked as needing attention.",
          ] },
        ],
      },
      {
        id: "subagents",
        h: "Sub-agents and side chat",
        blocks: [
          { p: "An agent can start sub-agents one level deep. They appear in the Sub-agents tab of the work panel." },
          { p: "Side chat is a separate conversation opened from a work-panel tab and nested under its parent in the sidebar." },
        ],
      },
      {
        id: "skills",
        h: "Skills",
        blocks: [
          { p: "Ave loads skills as needed and requests approval for previously unapproved content when required. By default, you can place user-installed skills in ~/.ave/skills." },
        ],
      },
      {
        id: "mcp",
        h: "MCP",
        blocks: [
          { p: "Connect MCP servers or import a Claude Desktop configuration. MCP apps that use ui:// cards appear as interactive cards in the conversation. MCP tools and plugin tools share one permission path." },
        ],
      },
      {
        id: "hooks",
        h: "Hooks",
        blocks: [
          { p: "Agent plugins can supply supported MCP servers, hooks and routine templates." },
          { p: "Shell scripts named pre-*.sh, post-*.sh and perm-*.sh run on PreToolUse, PostToolUse and PermissionRequest. The other events are reached only through a hooks.json configuration you have trusted. User and project hooks require approval of their current definition. Project hooks also require project trust." },
          { code: "PreToolUse  PostToolUse  PostToolUseFailure\nPermissionRequest  PermissionDenied\nUserPromptSubmit  SessionStart  Stop\nPreCompact  PostCompact" },
        ],
      },
      {
        id: "memory",
        h: "Memory and remote chat",
        blocks: [
          { p: "Memory is kept by the host, per project, and merges the project’s AGENTS.md. To keep instructions from agents.custom.md, copy them outside the managed block in your Ave home AGENTS.md." },
          { p: "The Telegram bridge pairs one private chat with one Ave conversation. It is off by default; turn it on in Settings → Connections → Remote surfaces." },
        ],
      },
    ],
  },
  data: {
    slug: "data",
    title: "Data and updates",
    summary: "The ~/.ave layout, app updates, Windows uninstall and automatic connections.",
    sections: [
      {
        id: "layout",
        h: "~/.ave",
        blocks: [
          { p: "Ave stores feature files in subfolders of its data directory. App preferences are stored separately in the app profile." },
          { dl: [
            ["settings.json", "Permission settings such as allowed folders. App settings are stored in ave-settings.json in the app profile."],
            ["secrets/", "Secret values"],
            ["plugins/", "Installed plugins and registry.json"],
            ["skills/", "Skills and their approvals"],
            ["sessions/", "Conversation sessions"],
          ] },
          { p: "Set AVE_HOME to move it." },
        ],
      },
      {
        id: "updates",
        h: "App updates",
        blocks: [
          { p: "Ave checks for newer versions. Choose Download, then confirm installation and restart. You can skip a version. Finish any plugin installation before installing an app update." },
          { p: "Unsigned Mac builds update manually. When Ave opens the website, download the new DMG and replace Ave in Applications." },
          { link: { to: "/download/", label: "Install steps for each system" } },
        ],
      },
      {
        id: "unsigned",
        h: "Uninstalling on Windows",
        blocks: [
          { p: "Uninstalling Ave on Windows keeps your chats, settings and other user data. Back them up before removing those files manually." },
        ],
      },
      {
        id: "outbound",
        h: "Connections the app opens by itself",
        blocks: [
          { p: "Besides the providers, plugins and servers you connect, the app opens a few connections of its own: the update check, this site’s service document, and the model catalog refresh, which is on by default. These fixed sources grant plugins no additional access." },
          { p: "The model catalog refresh fetches context-window and output-limit metadata from models.dev. Endpoint reports and your settings also determine the effective limits. Usage pricing still uses the app’s existing price table and your overrides." },
          { dl: [
            ["Where", "Only https://models.dev/api.json, a public document. The interactive app checks at launch and hourly, but requests at most once a day; failed attempts count too. Headless runs send no refresh request."],
            ["What is sent", "The request carries no account, API key, session authentication, cookie, prompt, file or conversation. The server sees your IP address and ordinary transport headers, including the user agent and language header."],
            ["How it is checked", "Internal addresses and redirects are refused. The body is capped at 16 MB after decompression. An invalid download leaves the usable catalog in place."],
            ["Cache", "Ave keeps up to five verified copies locally. An unusable pinned catalog prevents startup."],
            ["Turning it off", "Settings → Model → Model catalog, turn off Refresh the catalog daily. An administrator can turn refresh off with { \"modelCatalog\": { \"refresh\": \"off\" } } in the system policy file; a malformed or unreadable policy also disables it. A launcher can pin AVE_MODEL_CATALOG to bundled, a kept copy’s sha256, or an absolute catalog-file path, which disables refresh too."],
          ] },
        ],
      },
      {
        id: "service",
        h: "What the app reads from this site",
        blocks: [
          { p: "Ave reads /.well-known/ave-service.json on this site to learn whether there are announcements and whether the service has moved. Announcements are at /announcements/v1.json." },
        ],
      },
    ],
  },
};

export function docPages(locale: Locale): DocPage[] {
  const set = locale === "en" ? en : ko;
  return DOC_SLUGS.map((slug) => set[slug]);
}

export function docPage(locale: Locale, slug: string): DocPage | undefined {
  const set = locale === "en" ? en : ko;
  return (DOC_SLUGS as readonly string[]).includes(slug) ? set[slug as DocSlug] : undefined;
}
