import { getDownloads } from "./downloads";
import type { Locale } from "./i18n";
import { enclosingRepository, extensionApproval, hostApproval } from "./permission-copy";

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
  | { link: "download" | DocSlug };

interface DocSection {
  id: string;
  h: string;
  blocks: Block[];
}

export interface DocPage {
  slug: DocSlug;
  title: string;
  summary: string;
  sections: DocSection[];
}

export const DOC_SLUGS = ["start", "models", "workbench", "permissions", "plugins", "marketplace", "automation", "data"] as const;
export type DocSlug = (typeof DOC_SLUGS)[number];

/** The first-launch commands of the unsigned Mac build, as the download page shows them. */
const macFirstLaunch: Block[] = getDownloads("en")
  .filter((d) => d.os === "mac")
  .flatMap((d) => d.steps.flatMap((s) => (s.command ? [{ code: s.command }] : [])));

const ko: Record<DocSlug, DocPage> = {
  start: {
    slug: "start",
    title: "설치와 첫 실행",
    summary: "환영 창에서 모델을 연결하고 첫 답장을 받기까지.",
    sections: [
      {
        id: "platforms",
        h: "지원 환경",
        blocks: [
          { dl: [
            ["macOS", "macOS 15 이상, Apple Silicon(arm64)만 지원합니다. Intel Mac은 지원하지 않습니다."],
            ["Windows", "Windows 10 이상, x64 설치 파일."],
            ["Linux", "x86_64 AppImage."],
          ] },
          { link: "download" },
        ],
      },
      {
        id: "mac-first-launch",
        h: "Mac에서 처음 열기",
        blocks: [
          { p: "Mac용 Ave는 서명되지 않은 빌드입니다. DMG를 열어 Ave를 응용 프로그램 폴더로 옮긴 뒤 터미널에서 아래 두 명령을 차례로 실행하세요. 첫 번째 명령은 macOS의 격리 표시를 지우며 Mac 암호를 묻습니다. 두 번째 명령은 Ave를 엽니다." },
          ...macFirstLaunch,
        ],
      },
      {
        id: "first-run",
        h: "처음 열면",
        blocks: [
          { p: "환영 창에서 연결 방법을 고르고 설정 → 모델에서 연결 상태를 확인하세요. 첫 메시지를 보내고 답장이 오면 시작하기 탭의 체크리스트에 표시됩니다." },
          { link: "models" },
          { p: "터미널, 브라우저, 마켓플레이스, 작업 보드, 메모리에는 처음 열 때 간단한 안내가 표시됩니다. 각 안내는 한 번만 자동으로 뜨며, Ave를 켤 때마다 많아야 하나씩 나타납니다. 시작하기에서 끄거나 다시 볼 수 있으며, 투어에는 직접 지정한 단축키가 표시됩니다." },
          { p: "제목 표시줄의 ✦ 배지를 누르면 이번 버전의 새 기능을 볼 수 있습니다." },
        ],
      },
      {
        id: "layout",
        h: "창 크기에 맞는 작업 화면",
        blocks: [
          { link: "workbench" },
        ],
      },
      {
        id: "where",
        h: "데이터가 저장되는 곳",
        blocks: [
          { p: "대화와 플러그인 등은 Ave 홈에, 앱 환경설정은 별도 프로필에 저장됩니다. 자세한 위치는 데이터와 업데이트 문서에서 확인하세요." },
        ],
      },
    ],
  },
  models: {
    slug: "models",
    title: "모델과 로그인",
    summary: "연결 상태와 구독 사용량을 확인하고 대화 중 전환할 모델을 선택하세요.",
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
          { p: "OpenAI는 ChatGPT 구독, ChatGPT 플랜(ChatGPT 계정으로 로그인), API 키 중 하나로 연결합니다. ChatGPT 구독은 codex CLI로 브라우저나 디바이스 코드를 사용해 로그인합니다. ChatGPT 플랜은 CLI 없이 브라우저에서 로그인합니다. 로그인 주소와 토큰은 설정 화면에 나타나지 않습니다." },
        ],
      },
      {
        id: "subscriptions",
        h: "구독으로 연결",
        blocks: [
          { dl: [
            ["ChatGPT 구독", "내가 설치한 codex CLI를 Ave 전용 격리 폴더에서 실행해 로그인합니다. Ave에는 codex CLI가 들어 있지 않으며, 찾지 못하면 설정에서 공식 설치 방법을 안내합니다."],
            ["ChatGPT 플랜", "브라우저에서 ChatGPT 계정으로 로그인하고 Ave가 플랜을 사용하도록 허용합니다. 로그인 정보는 이 컴퓨터에 암호화해 보관합니다. 계정, 워크스페이스, 정책에 따라 사용할 수 없을 수 있습니다."],
            ["Claude 구독", "Ave가 자동으로 찾은 공식 claude CLI를 실행합니다. 앱 전용 설정 폴더를 쓰고, OAuth 토큰을 읽거나 API 키를 재사용하지 않습니다. CLI 자체 도구는 꺼지고 Ave의 도구만 MCP 브리지로 쓰입니다. 모델을 직접 고르거나 CLI 기본값을 쓸 수 있습니다. 이 경로에서는 이미지를 첨부할 수 없습니다."],
          ] },
          { p: "구독 자격 증명은 API 키가 되지 않고, 경로 사이에서 몰래 다른 경로로 넘어가지 않습니다." },
        ],
      },
      {
        id: "usage",
        h: "구독 한도 확인하기",
        blocks: [
          { p: "모델 선택기에 연결 상태가 표시됩니다. 지원되는 구독에서는 사용량을 확인할 때 마지막 관측 시각과 한도 갱신 시각을 함께 보세요. 한도를 빠르게 소진하면 경고가 표시됩니다." },
          { p: "요청 비용은 실제로 답변을 보낸 연결을 기준으로 계산합니다." },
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
    summary: "프로젝트 홈에서 진행 상황을 보고 대화별로 파일, 페이지, 명령을 확인하세요.",
    sections: [
      {
        id: "project-home",
        h: "자리를 비운 동안의 작업 확인하기",
        blocks: [
          { p: "프로젝트 홈에서 최근 대화, 부재 중 활동, 다가오는 일정과 루틴 상태를 확인하세요. 예약 작업의 결과는 연결된 대화에 남습니다." },
          { link: "automation" },
          { p: "밝은 테마와 어두운 테마에서 대화, 작업 보드, 사이드바의 대비와 여백이 조정됐습니다. 알림 배지와 응답이 필요한 카드 표시를 구분해 보세요." },
        ],
      },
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
            ["Enter", "답변이 진행 중이면 메시지를 그 답변의 다음 단계에 반영합니다. 설정 → 채팅에서 답변이 끝난 뒤 보내도록 바꿀 수 있습니다."],
            ["⌥ / Alt + Enter", "Enter와 반대로 동작합니다. 기본 설정에서는 메시지를 대기열에 넣고 답변이 끝난 뒤 보냅니다."],
            ["⌘ / Ctrl + Enter", "진행 중인 턴을 멈추고 바로 보냅니다."],
          ] },
          { p: "대기 메시지는 보낼 수 있을 때까지 상태와 함께 남습니다. 응답을 중단하면 출력이 멈추고 중단 표시가 남습니다. 새 대화를 열거나 현재 대화를 삭제하면 이전 대화의 응답이 다시 나타나지 않습니다." },
          { p: "구조화 출력을 지원하는 모델에서는 답변이 끝난 뒤 별도 요청으로 후속 답변을 제안합니다. 입력창 근처의 제안 중에서 이어서 보낼 말을 고를 수 있습니다." },
        ],
      },
      {
        id: "messages",
        h: "메시지 동작",
        blocks: [
          { p: "내 메시지 위에 마우스를 올리면 편집, 분기, 여기로 돌아오기가 나타납니다. 응답이 끝난 뒤 ‘여기로 돌아오기’를 선택하면 해당 메시지부터 이후 내용까지 대화와 대기열, 저장된 세션에서 지우고 그 메시지를 입력창에 돌려놓습니다." },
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
        id: "commands",
        h: "터미널과 백그라운드 명령",
        blocks: [
          { p: "직접 연 터미널은 호스트 셸입니다. 사이드 패널에서는 공유할 출력을 직접 첨부하세요. 에이전트가 입력할 수 있는 터미널은 셸 통합이 작동하는 zsh와 bash입니다. 이런 작업 공간 터미널에서 명령을 맡기려면 해당 터미널에 연결한 대화에서 요청하세요." },
          { p: "격리 작업을 오래 실행하려면 대화에서 백그라운드 명령을 사용하세요. macOS와 Linux에서는 격리된 Bash 명령의 출력을 작업 패널에서 확인하거나 실행을 중지할 수 있습니다." },
          { p: "Windows에서는 PowerShell 출력이 UTF-8로 표시되며 PowerShell 7이 없어도 Windows PowerShell 터미널을 열 수 있습니다. 연결된 Git 작업 트리와 저장소 밖 폴더도 열 수 있습니다." },
        ],
      },
      {
        id: "sidebar",
        h: "사이드바",
        blocks: [
          { p: "사이드바에서 대화를 펼치면 연결된 페이지와 터미널을 볼 수 있습니다. 대화를 바꾸면 작업 패널도 따라갑니다. 에이전트가 연 페이지는 뒤에 남아 있고 캡처는 해당 페이지의 대화에 첨부됩니다." },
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
    summary: "승인 카드가 뜨는 이유와 저장 범위, 셸 격리 상태, 진단 로그를 확인하세요.",
    sections: [
      {
        id: "modes",
        h: "권한 모드",
        blocks: [
          { dl: [
            ["기본", "사용자가 보낸 대화 턴에서는 체크포인트로 복구할 수 있는 프로젝트 내부 편집과 격리 셸 명령을 승인 카드 없이 실행할 수 있습니다. 명시적 확인·거부 규칙과 보호 작업 검사는 계속 적용됩니다."],
            ["자동 검토", "검토 대상 중 저위험과 중위험 요청을 허용합니다. 고위험으로 거부되면 에이전트는 중단하거나, 사용자 지시를 근거로 한 번 더 검토를 요청하거나, 사용자에게 물을 수 있습니다. 검토 오류나 중단 시에는 사용자에게 묻습니다."],
            ["허용", "일반 요청을 허용합니다. 거부 규칙, 호스트 자격증명 저장소 차단, 보호 경로 등 강제 일회 확인은 유지합니다."],
          ] },
          { p: "기존 ‘쓰기 허용’은 ‘기본’에 통합됩니다. 승인할 사람이 없는 루틴에서 기본 모드는 격리 셸의 검증된 읽기 전용 명령만 허용합니다. 프로젝트 내부 편집에는 저장된 프로젝트 허용 규칙이 필요합니다." },
          { link: "automation" },
        ],
      },
      {
        id: "order",
        h: "먼저 적용되는 규칙",
        blocks: [
          { ul: [
            "차단 조건과 거부 규칙이 우선합니다. 보호 경로 변경이나 중요한 파일 삭제처럼 별도 확인이 필요한 작업은 매번 직접 승인해야 합니다.",
            "프로젝트 안의 검증된 읽기와 일부 Git 및 PowerShell 조회는 승인 카드 없이 실행됩니다.",
            "한 턴에 3회 연속 또는 총 20회 거부되면 자동 검토가 일시 중지됩니다.",
            "승인할 사람이 없으면 직접 확인이 필요한 요청은 거부됩니다.",
          ] },
        ],
      },
      {
        id: "user-owned",
        h: "내 브라우저와 호스트 터미널",
        blocks: [
          { p: "직접 연 브라우저 탭과 대화에 연결한 호스트 터미널은 대화마다 하나의 승인 방식을 공유합니다. 처음 동작을 맡길 때 ‘모두 질문’(기본값), ‘오토’, ‘이 세션 모두 허용’ 중 하나를 고릅니다. 모두 허용을 선택해도 명시적 확인 규칙과 필수 검사는 그대로 적용됩니다." },
          { p: "오토는 사용자 요청과 현재 작업 단계에 맞는 동작인지, 대상 탭·페이지나 명령이 맞고 요청하지 않은 일이 섞이지 않았는지만 확인합니다. 일반 위험도 검증이 아니며, 오류·의도 부족·불확실성은 일반 카드로 확인합니다." },
          { p: "카드를 닫으면 실행하지 않습니다. ‘모두 질문’으로 현재 동작을 승인해도 다음 동작은 다시 묻습니다. 무인 실행에서는 두 대상 모두 사용할 수 없습니다. 직접 입력한 명령은 호스트 셸에서 실행됩니다." },
        ],
      },
      {
        id: "approve",
        h: "승인",
        blocks: [
          { p: "승인 카드의 도움말에서 요청 이유와 선택지별 허용 범위를 확인하세요. 셸 명령은 실행 위치와 작업 폴더를 살펴보고, 해당 옵션이 있으면 이번 대화에 한해 허용할 수 있습니다. 공간이 충분하면 카드를 열어 둔 채 메시지를 작성할 수 있습니다." },
          { p: "설정 → 권한에서 부재 중 대기 시간을 정하세요. 최근 거부 목록에서는 다시 실행할 수 있는 요청을 새 카드로 검토할 수 있습니다. 업데이트 후 이전 격리 환경에서 저장한 승인 일부는 다음 요청 때 한 번 더 확인합니다." },
          { p: "MCP 승인을 저장하면 같은 서버의 해당 도구에 인수와 관계없이 적용됩니다. 에이전트 브라우저에서 특정 사이트를 허용하면 같은 대화에 사용자가 참여 중이라면 동일 출처의 웹 가져오기도 허용될 수 있습니다. 모든 사이트 허용은 브라우저에만 적용됩니다." },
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
            ["macOS", "Seatbelt로 셸을 격리합니다."],
            ["Linux", "격리 검사를 통과하면 bubblewrap을 사용합니다."],
            ["Windows", "시작 검사에서 MXC 컨테이너가 준비될 때까지 기다리세요. 이 PC에서 컨테이너를 사용할 수 없다면 Windows 11을 업데이트하면 해결될 수 있습니다. 이전 셸 로컬 네트워크 설정은 무시되고 다음 저장 때 삭제됩니다."],
          ] },
          { p: hostApproval.ko },
          { p: "연결한 호스트 터미널에서는 이 확인을 통과한 뒤에도 대화에서 정한 승인 방식이 적용됩니다." },
          { p: enclosingRepository.ko },
          { p: "Windows MXC 셸의 프록시 연결은 Ave를 거치고, DNS는 Windows 호스트의 이름 확인 서비스를 사용합니다. 시작 검사에서 직접 IP 통신의 차단 여부를 확인하지 못할 수 있으며 컨테이너로 들어오는 연결의 차단도 확인되지 않았습니다." },
        ],
      },
      {
        id: "audit",
        h: "진단 로그",
        blocks: [
          { p: "설정 → 진단에서 앱 로그에 기록된 최근 권한 결정을 확인하세요. 로그에서는 인코딩된 자격 증명과 개인 홈 경로를 가립니다. 홈 폴더에 권한 문제가 생기면 Ave가 상태와 복구 방법을 안내합니다." },
        ],
      },
    ],
  },
  plugins: {
    slug: "plugins",
    title: "플러그인 설치와 격리",
    summary: "Local Indexer로 문서를 찾고, 익스텐션을 설치하고, 실행 권한을 확인하세요.",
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
          { p: "Ave 0.18.0은 호스트 프로토콜 5를 사용합니다. 0.18.0에서 추가된 destructiveHint를 사용하는 플러그인은 최소 앱 버전 0.18.0을 선언하고, 새 기능을 쓰지 않는 플러그인은 지금의 최소 버전을 유지합니다. 의존성 선언이나 워커 출력 게시처럼 0.17.0에서 추가된 기능을 사용하는 플러그인은 최소 앱 버전 0.17.0을, 기기 코드 인증까지만 사용하는 플러그인은 0.16.0을 선언합니다. 도구 핸들러는 handlers 객체 자체의 함수 속성으로 정의하세요. 상속된 메서드만 있는 도구는 비활성화됩니다." },
        ],
      },
      {
        id: "install",
        h: "설치",
        blocks: [
          { p: "마켓플레이스 탭이나 링크로 설치합니다. 링크는 확인 화면만 열고, 설치는 내가 확인한 다음에 일어납니다." },
          { p: "Windows에서는 확인 가능한 기존 MCP 설치를 한 번 이전합니다. 확인할 수 없는 설치나 자격 증명은 복구용으로 보존하고 실행에 사용하지 않습니다. 마켓플레이스에서 확인되지 않은 일부 공급자·메시징 패키지에 복구 항목이 표시되면 검토 후 다시 설치하거나 제거하세요." },
          { code: "ave://install/<kind>/<name>@<source>\nave://uninstall/<kind>/<name>@<source>\nave://marketplace/add?url=<repository>" },
          { p: "로컬 Agent Plugin에서 스킬과 지원되는 MCP 서버를 설정할 수 있습니다. 개발 중에는 로컬 스킬이나 빌드한 Ave 익스텐션을 연결해 확인하세요. 패키지 변경과 설치 상태에 맞춰 활성화 상태가 갱신됩니다." },
          { link: "marketplace" },
        ],
      },
      {
        id: "isolation",
        h: "격리와 네트워크",
        blocks: [
          { ul: [
            "익스텐션 격리는 셸 격리와 별도로 켭니다. Windows에서는 격리를 요청하면 시작할 때마다 MXC를 확인합니다. " + extensionApproval.ko,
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
          { p: "첫 실행 때 Ave는 공식 마켓플레이스에서 두 플러그인의 설치를 시도합니다. 사용할 수 없다면 마켓플레이스에서 설치 상태를 확인하세요." },
          { dl: [
            ["Local Indexer", "색인한 문서를 키워드나 의미로 찾거나 두 검색 방식을 함께 사용합니다. 예를 들어 ‘지난 회의에서 납기 변경을 논의한 문서를 찾아 원문을 보여 줘’라고 요청해 보세요."],
            ["회의", "허락을 받고 오디오를 녹음한 뒤 회의를 받아쓰고 요약합니다."],
          ] },
        ],
      },
      {
        id: "alerts",
        h: "알림과 제안",
        blocks: [
          { p: "알림은 종류별로 끌 수 있습니다. 플러그인이 대화를 제안해도 사용자가 수락해야 시작됩니다." },
        ],
      },
    ],
  },
  marketplace: {
    slug: "marketplace",
    title: "마켓플레이스",
    summary: "패키지 출처와 설치 계획, 업데이트 권한, 조직 정책을 확인하세요.",
    sections: [
      {
        id: "repo",
        h: "패키지 찾기",
        blocks: [
          { p: "마켓플레이스에서 플러그인, 스킬, MCP 서버, 모델 제공자 등을 찾으세요. 추가 메뉴에서 Git 저장소를 마켓플레이스로 등록하거나 패키지 하나만 설치할 수 있습니다. 첫 동기화 후에는 패키지의 출처와 내 운영체제 및 앱 버전과의 호환성을 확인하세요." },
        ],
      },
      {
        id: "sources",
        h: "소스",
        blocks: [
          { dl: [
            ["공식", "Ave에 들어 있는 소스입니다. 호스트 비밀 값 권한을 받을 수 있는 유일한 소스입니다."],
            ["관리", "기기 정책 파일의 marketplaces.additional 로 조직이 추가합니다."],
            ["사용자 지정", "마켓플레이스의 추가 메뉴에서 등록합니다."],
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
    title: "작업 보드와 자동화",
    summary: "반복 작업을 예약하고 휴대전화로 검토하거나, 작업에서 얻은 교훈을 스킬로 저장하세요.",
    sections: [
      {
        id: "templates",
        h: "반복 작업을 템플릿으로 만들기",
        blocks: [
          { p: "대화에서 ‘매주 회의록을 모아 결정 사항과 다음 할 일을 정리하는 템플릿을 제안해 줘’라고 요청해 보세요. 작업 보드에서 단계별 작업 공간, 하위 에이전트, 검토 조건과 승인 시점을 확인하세요." },
          { p: "승인한 버전을 예약하세요. 무인 실행 요건을 충족하면 예산과 중단 조건을 적용할 수 있습니다. 중간 산출물은 다음 단계로 넘어가기 전에 따로 승인을 요청할 수 있습니다." },
          { p: "선택한 프로젝트는 각 단계에 필요한 파일의 원본입니다. 각 단계는 별도로 준비한 작업 공간에서 실행됩니다. Git 프로젝트는 작업 트리를 만들고, 그 외에는 새 폴더에 지정한 입력 파일을 복사합니다." },
          { p: "기본적으로 무시된 파일과 폴더는 제외됩니다. Git 작업 트리에서는 조건에 맞는 무시된 파일을 복사하거나 폴더를 연결하도록 직접 지정할 수 있습니다. Git LFS 작업도 지원합니다." },
          { p: "루틴이나 단계가 막히면 실패 사유를 확인하고 해당 카드로 이동하세요. 실패한 단계는 다시 시도할 수 있습니다." },
        ],
      },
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
        id: "phone",
        h: "휴대전화에서 요청 검토하기",
        blocks: [
          { p: "Tailnet 연결 안내에 따라 휴대전화를 연결하세요. 공유된 작업 상태를 보고 지원되는 산출물과 앱 제어 요청의 승인 카드를 검토할 수 있습니다. 연결 권한이 유효한 동안에만 결정을 보낼 수 있습니다." },
          { link: "permissions" },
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
          { p: "원격 MCP 서버 설정에 따라 기기 코드로 로그인하고 키에 묶인 자격 증명을 사용할 수 있습니다. 이 방식을 요구하는 연결에서 지원을 확인할 수 없으면 연결을 거부합니다. 기기 코드 인증을 선택한 익스텐션은 호스트를 통해 만료와 취소를 처리합니다." },
          { p: "검증된 스킬 리소스는 동의를 받은 뒤 사용합니다. 대화에서 서버 작업의 진행 상황과 결과를 이어서 확인할 수 있습니다. MCP 앱 카드는 리소스가 선언한 기능만 사용할 수 있습니다." },
        ],
      },
      {
        id: "cli",
        h: "터미널에서 연결하기",
        blocks: [
          { p: "Windows와 macOS에서는 앱 설정에서 ave 명령을 설치하세요. ave guide로 사용법을 읽고 ave skills로 스킬을 확인합니다. ave mcp로 외부 에이전트를 연결한 뒤 위험한 변경은 앱에 표시되는 승인 카드에서 검토하세요." },
        ],
      },
      {
        id: "hooks",
        h: "훅",
        blocks: [
          { p: "pre-*.sh 는 PreToolUse, post-*.sh 는 PostToolUse, perm-*.sh 는 PermissionRequest 에 연결되는 셸 스크립트입니다. 그 밖의 이벤트는 신뢰 확인을 거친 hooks.json 설정으로만 연결합니다. 사용자 훅과 프로젝트 훅은 현재 정의가 승인되어 있어야 하며, 프로젝트 훅에는 프로젝트 신뢰도 필요합니다." },
          { code: "PreToolUse  PostToolUse  PostToolUseFailure\nPermissionRequest  PermissionDenied\nUserPromptSubmit  SessionStart  SessionEnd  Stop\nSubagentStart  SubagentStop  Notification\nPreCompact  PostCompact" },
        ],
      },
      {
        id: "memory",
        h: "메모리와 지침",
        blocks: [
          { p: "메모리에서 종류와 출처로 항목을 걸러 보세요. 메모리 맵에서는 관련 항목을 따라갈 수 있습니다. 작업을 마친 뒤 알려 준 교훈은 스킬에 반영할 수 있으며 저장을 되돌릴 수도 있습니다. Ave는 겹치거나 오래된 메모리를 자동으로 정리하며, 정리된 메모리는 메모리 패널에서 복원할 수 있습니다. 정리에 쓸 모델은 설정 → 모델에서 고릅니다." },
          { p: "Ave 홈의 AGENTS.md에서 개인 지침은 관리 블록 바깥에 적으세요. 빌드가 바뀌면 Ave가 이 블록을 갱신합니다. 이전 agents.custom.md의 지침은 직접 옮겨야 합니다." },
        ],
      },
    ],
  },
  data: {
    slug: "data",
    title: "데이터와 업데이트",
    summary: "저장 위치와 업데이트, 문서 편집, 앱이 자동으로 연결하는 서비스를 확인하세요.",
    sections: [
      {
        id: "layout",
        h: "~/.ave",
        blocks: [
          { p: "Ave는 데이터 디렉터리의 하위 폴더에 기능별 파일을 저장합니다. 백업할 때는 ~/.ave를 복사하세요. 키와 내장 브라우저 데이터는 앱 데이터 폴더에 따로 있습니다." },
          { dl: [
            ["config/ave-settings.json", "앱 설정"],
            ["config/settings.json", "허용 폴더 등 권한 설정"],
            ["secrets/", "비밀 값"],
            ["plugins/", "설치한 플러그인과 registry.json"],
            ["skills/", "스킬과 승인 기록"],
            ["sessions/", "대화 세션"],
          ] },
          { p: "위치는 AVE_HOME 환경 변수로 바꿀 수 있습니다." },
        ],
      },
      {
        id: "documents",
        h: "문서 편집",
        blocks: [
          { p: "Windows에서 통합 문서를 편집할 수 있습니다. 문서 엔진의 변환 기능은 아직 Windows에서 사용할 수 없습니다. Linux에서는 필요한 필터가 확인된 경우에만 문서 엔진을 사용할 수 있습니다." },
        ],
      },
      {
        id: "updates",
        h: "앱 업데이트",
        blocks: [
          { p: "Ave는 새 버전을 확인합니다. 다운로드를 선택한 뒤 설치와 재시작을 확인하세요. 특정 버전은 건너뛸 수 있습니다. 플러그인 설치가 끝난 뒤 앱을 업데이트할 수 있습니다." },
          { p: "서명되지 않은 Mac 빌드는 수동으로 업데이트합니다. Ave가 웹사이트를 열면 새 DMG를 받아 응용 프로그램 폴더의 Ave를 교체하세요." },
          { link: "download" },
        ],
      },
      {
        id: "unsigned",
        h: "Windows에서 제거하기",
        blocks: [
          { p: "Windows에서 Ave를 제거해도 대화와 설정 등 사용자 데이터는 남습니다. 직접 삭제하기 전에 백업하세요." },
          { p: "새 설치 프로그램은 샌드박스 계정을 만들지 않습니다. 이전 설치의 계정, 그룹, 네트워크 필터, 레지스트리 항목, 상태 파일과 접근 권한은 업데이트하거나 앱을 제거한 뒤에도 남을 수 있습니다." },
        ],
      },
      {
        id: "outbound",
        h: "앱이 스스로 여는 외부 연결",
        blocks: [
          { p: "내가 연결한 제공자, 플러그인, 서버 말고도 앱이 스스로 여는 연결이 몇 가지 있습니다. 업데이트 확인, GitHub에 있는 공식 마켓플레이스 확인, 이 사이트의 서비스 문서, 그리고 기본으로 켜져 있는 모델 카탈로그 갱신입니다. 이 고정된 출처들은 플러그인에게 추가 접근을 주지 않습니다." },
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
    summary: "Choose a connection, send a message and get your first reply.",
    sections: [
      {
        id: "platforms",
        h: "Supported systems",
        blocks: [
          { dl: [
            ["macOS", "macOS 15 or later on Apple Silicon (arm64). Intel Macs are not supported."],
            ["Windows", "Windows 10 or later, x64 installer."],
            ["Linux", "x86_64 AppImage."],
          ] },
          { link: "download" },
        ],
      },
      {
        id: "mac-first-launch",
        h: "First launch on a Mac",
        blocks: [
          { p: "Ave for Mac is an unsigned build. Open the DMG, drag Ave into Applications, then run these two commands in Terminal, one after the other. The first clears the macOS quarantine flag and asks for your Mac password. The second opens Ave." },
          ...macFirstLaunch,
        ],
      },
      {
        id: "first-run",
        h: "On first launch",
        blocks: [
          { p: "Choose a connection in the welcome window and check its status in Settings → Model. Send a message. When the first reply arrives, Getting Started marks it on your checklist." },
          { link: "models" },
          { p: "A short guide appears the first time you open Terminal, Browser, Marketplace, Work Board or Memory. Each guide opens by itself only once, and at most one appears each time Ave starts. Turn guides off or replay them in Getting Started. The tour uses your own shortcuts." },
          { p: "Select ✦ in the title bar to see what’s new in this version." },
        ],
      },
      {
        id: "layout",
        h: "A workspace that fits the window",
        blocks: [
          { link: "workbench" },
        ],
      },
      {
        id: "where",
        h: "Where your data lives",
        blocks: [
          { p: "Ave keeps conversations and plugins in its home directory and app preferences in a separate profile. See Data and updates for the layout." },
        ],
      },
    ],
  },
  models: {
    slug: "models",
    title: "Models and sign-in",
    summary: "Check connection status and subscription usage, then choose which models can take over mid-conversation.",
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
          { p: "Connect OpenAI with a ChatGPT subscription, a ChatGPT plan (Sign in with ChatGPT) or an API key. The ChatGPT subscription choice signs in through the codex CLI, in the browser or with a device code. The ChatGPT plan choice signs in through the browser without a CLI. Sign-in URLs and tokens never appear on the settings page." },
        ],
      },
      {
        id: "subscriptions",
        h: "Using a subscription",
        blocks: [
          { dl: [
            ["ChatGPT subscription", "Sign in through the codex CLI you installed, run in an Ave-only isolated folder. Ave does not ship the CLI; if it is not found, Settings shows the official install methods."],
            ["ChatGPT plan", "Sign in with ChatGPT in the browser and allow Ave to use your plan. Ave keeps the sign-in encrypted on this computer. Your account, workspace or policy may not allow plan usage."],
            ["Claude subscription", "Ave launches the official claude CLI Ave discovers automatically. It uses an app-owned config folder and never reads OAuth tokens or reuses API keys. The CLI’s own tools are off; only Ave’s tools are offered, through its MCP bridge. Choose a model or keep the CLI default. This route does not accept image attachments."],
          ] },
          { p: "Subscription credentials never become API keys, and there is no silent fallback from one route to another." },
        ],
      },
      {
        id: "usage",
        h: "Check your subscription limits",
        blocks: [
          { p: "The model picker shows connection status. For supported subscriptions, check when usage was last measured and when the limit resets. Ave warns you if you are using your allowance quickly." },
          { p: "Ave calculates each request’s cost using the connection that served the reply." },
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
    summary: "Catch up on project activity and find the files, pages and commands for each conversation.",
    sections: [
      {
        id: "project-home",
        h: "Catch up from project home",
        blocks: [
          { p: "Check recent chats, activity since you left, upcoming events and routine status. Open the linked conversation to read a scheduled run’s results." },
          { link: "automation" },
          { p: "Chat, the Work Board and the sidebar have updated contrast and spacing in both themes. Look for the distinct marker on cards awaiting your response alongside notification badges." },
        ],
      },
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
            ["Enter", "During a reply, your message steers it at the next step. In Settings → Chat you can make Enter send after the reply finishes instead."],
            ["⌥ / Alt + Enter", "Does the opposite of Enter. By default, it queues your message and sends it after the reply finishes."],
            ["⌘ / Ctrl + Enter", "Stops the running turn and sends now."],
          ] },
          { p: "Queued messages stay visible with their status until sent. Stopping a reply ends the stream and marks it as stopped. Opening a new chat or deleting the current one keeps the previous reply out of view." },
          { p: "With models that support structured output, Ave makes a separate request after each answer to suggest replies. Choose a chip to continue the conversation." },
        ],
      },
      {
        id: "messages",
        h: "Message actions",
        blocks: [
          { p: "Hover over your message to edit it, fork the conversation or choose Return here. Once the reply ends, Return here removes that message and everything after it from the transcript, queue and saved session, then puts its text back in the composer." },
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
        id: "commands",
        h: "Terminals and background commands",
        blocks: [
          { p: "A terminal you open runs a host shell. In the side panel, attach the output you want to share. Agents can type only into zsh and bash terminals with shell integration. To delegate a command in such a workspace terminal, ask in the chat bound to that terminal." },
          { p: "For long isolated jobs, use a background command in the conversation. On macOS and Linux, track the output of an isolated Bash task or stop it in the task panel." },
          { p: "PowerShell output uses UTF-8 on Windows. You can open Windows PowerShell if PowerShell 7 is missing. You can also open linked Git worktrees and folders outside repositories." },
        ],
      },
      {
        id: "sidebar",
        h: "The sidebar",
        blocks: [
          { p: "Expand a conversation in the sidebar to find its pages and terminals. The work panel follows that conversation. Pages opened by the agent stay in the background, and captures attach to the corresponding page’s chat." },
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
    summary: "Understand approval cards, saved rules, shell isolation and diagnostic logs.",
    sections: [
      {
        id: "modes",
        h: "Permission modes",
        blocks: [
          { dl: [
            ["Default", "In user-sent chat turns, checkpoint-backed in-project edits and isolated shell commands can run without a card. Explicit ask and deny rules and protected-operation checks still apply."],
            ["Auto review", "The reviewer allows low and medium risk requests. After a high-risk denial, the agent can stop, cite your instructions once for another review or ask you. Errors and interruptions go to you."],
            ["Allow", "Allows ordinary requests. Deny rules, host credential-store blocks and mandatory one-shot approvals remain in force."],
          ] },
          { p: "Allow writes merges into Default. In routines without a live approver, Default allows only verified read-only commands in isolated shells. Edits inside the project require a saved project grant." },
          { link: "automation" },
        ],
      },
      {
        id: "order",
        h: "Which rules apply first",
        blocks: [
          { ul: [
            "Blocks and deny rules take priority. Protected operations such as changes to protected paths and critical deletions require fresh approval each time.",
            "Verified reads inside the project and some Git and PowerShell queries run without a card.",
            "Three consecutive denials or 20 in one turn pause automatic review.",
            "Requests that require a person are denied when no approver is available.",
          ] },
        ],
      },
      {
        id: "user-owned",
        h: "Your browser and host terminal",
        blocks: [
          { p: "Tabs you opened and the host terminal bound to the conversation share one choice for that conversation only. The first eligible action offers Ask every time (the default), Auto or Allow all this session. Even with Allow all, explicit ask rules and mandatory checks still apply." },
          { p: "Auto checks only whether the action follows your request and current task step, targets the intended tab/page or command, and adds no unrequested steps. It is not general risk review. Errors, missing intent or uncertainty fall back to a normal card." },
          { p: "Closing the card cancels the action. With Ask every time, confirming one action leaves the next one up to you. Unattended runs cannot use either surface. Commands you type run in the host shell." },
        ],
      },
      {
        id: "approve",
        h: "Approving",
        blocks: [
          { p: "Open the help on a card to see why Ave is asking and what each choice allows. Check the execution location and folder before granting shell access for this conversation when offered. With enough room you can keep typing while the card is open." },
          { p: "Set the wait time in Settings → Permissions. Recently denied lets you retry eligible requests with a fresh card. After an update, Ave may ask once more for approvals saved under the previous sandbox identifier." },
          { p: "A saved MCP approval covers all arguments of that tool on that server. A site-specific browser grant can also cover fetches from the exact same origin in the same attended conversation. An all-sites grant applies only to the browser." },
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
            ["macOS", "Seatbelt isolates the shell."],
            ["Linux", "Ave uses bubblewrap when the isolation checks pass."],
            ["Windows", "Wait for the startup check to confirm MXC is ready. If this PC cannot provide the containers, updating Windows 11 may add them. Ave ignores the previous shell local network setting and removes it on the next save."],
          ] },
          { p: hostApproval.en },
          { p: "In a bound host terminal, the conversation’s shared approval choice still applies after this check." },
          { p: enclosingRepository.en },
          { p: "Proxied connections from Windows MXC shells go through Ave, and DNS uses the Windows host resolver. Startup measurements can leave direct IP blocking unknown. Inbound blocking is also unverified." },
        ],
      },
      {
        id: "audit",
        h: "Diagnostic logs",
        blocks: [
          { p: "Open Settings → Diagnostics to see recent permission decisions in the app log. Ave masks encoded credentials and personal home paths in logs. If home directory permissions need attention, Ave shows the status and recovery steps." },
        ],
      },
    ],
  },
  plugins: {
    slug: "plugins",
    title: "Installing and isolating plugins",
    summary: "Search documents with Local Indexer, install extensions and check their permissions.",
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
          { p: "Ave 0.18.0 serves host protocol 5. A plugin that uses destructiveHint, added in 0.18.0, declares minimum app version 0.18.0; a plugin that uses nothing new keeps its current minimum. For features added in 0.17.0, such as declared dependencies and worker output publication, declare minimum app version 0.17.0. A plugin that needs nothing newer than device-code authentication declares 0.16.0. Define each tool handler as a function property on the handlers object itself. A tool with only an inherited method is disabled." },
        ],
      },
      {
        id: "install",
        h: "Installing",
        blocks: [
          { p: "Install from the Marketplace tab or from a link. A link only opens a confirmation screen; nothing installs until you confirm." },
          { p: "On Windows, verified legacy MCP installations migrate once. Ave keeps installations or credentials it cannot verify for recovery and withholds them from use. If Marketplace shows a recovery entry for an unverifiable provider or messaging package, review it and choose reinstall or remove." },
          { code: "ave://install/<kind>/<name>@<source>\nave://uninstall/<kind>/<name>@<source>\nave://marketplace/add?url=<repository>" },
          { p: "Configure skills and supported MCP servers from a local Agent Plugin. During development, link local skills or a built Ave extension. Activation follows package changes and installation status." },
          { link: "marketplace" },
        ],
      },
      {
        id: "isolation",
        h: "Isolation and network",
        blocks: [
          { ul: [
            "Enable extension isolation separately from shell isolation. When requested, Windows checks MXC at each startup. " + extensionApproval.en,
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
          { p: "On first launch Ave tries to install both plugins from the official marketplace. If either is missing, check its installation status in Marketplace." },
          { dl: [
            ["Local Indexer", "Search indexed documents by keyword, by meaning or with both together. Try asking “Find the meeting notes where we discussed changing the deadline and show me the original.”"],
            ["Meeting", "Records audio with your permission, then transcribes and summarizes the meeting."],
          ] },
        ],
      },
      {
        id: "alerts",
        h: "Alerts and suggestions",
        blocks: [
          { p: "You can turn off individual alert types. A conversation suggested by a plugin starts only when you accept it." },
        ],
      },
    ],
  },
  marketplace: {
    slug: "marketplace",
    title: "Marketplace",
    summary: "Review package sources, installation plans, updates and organization policy.",
    sections: [
      {
        id: "repo",
        h: "Find a package",
        blocks: [
          { p: "Find plugins, skills, MCP servers and model providers in Marketplace. Use Add to register a Git repository as a marketplace or install a single package. After the first sync, check the package source and compatibility with your system and app version." },
        ],
      },
      {
        id: "sources",
        h: "Sources",
        blocks: [
          { dl: [
            ["Official", "Built into Ave. The only source whose plugins can be granted host secrets."],
            ["Managed", "Added by an organisation through marketplaces.additional in the machine policy file."],
            ["Custom", "Register a source from the Add menu in Marketplace."],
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
    title: "Work Board and automation",
    summary: "Schedule repeatable work, review requests from your phone and save lessons to skills.",
    sections: [
      {
        id: "templates",
        h: "Turn recurring work into a template",
        blocks: [
          { p: "Try asking “Suggest a weekly template that turns meeting notes into decisions and next steps.” In the Work Board, check each stage’s workspace, subagents, review criteria and approvals." },
          { p: "Schedule the version you approve. For eligible unattended runs, set a budget and stop conditions. You can require separate approval of an intermediate output before the next stage." },
          { p: "The selected project is the source. Each stage runs in its own prepared workspace. For Git projects, Ave creates a worktree. Otherwise, it seeds a new folder with the stage’s declared inputs." },
          { p: "Ignored files and folders are excluded by default. For Git worktrees, you can opt in to copying eligible ignored files or linking eligible ignored folders. Ave also handles Git LFS operations." },
          { p: "If a routine or stage is blocked, check the reason and open the linked card. You can retry a failed stage." },
        ],
      },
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
        id: "phone",
        h: "Review requests on your phone",
        blocks: [
          { p: "Follow the Tailnet instructions to pair your phone. Check shared work status and review approval cards for supported outputs and app control requests. You can send decisions while your device still has permission." },
          { link: "permissions" },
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
          { p: "Depending on the remote MCP server, you can sign in with a device code and use credentials bound to a key. If the connection requires key binding and it is unavailable, Ave refuses the connection. Extensions that opt in can use the host to handle device code expiry and cancellation." },
          { p: "Verified skill resources require your consent. Return to the conversation to check progress and results of server tasks. Each MCP app card can use only the capabilities its resource declares." },
        ],
      },
      {
        id: "cli",
        h: "Connect from the command line",
        blocks: [
          { p: "On Windows and macOS, install the ave command from Settings. Run ave guide for instructions and ave skills to explore skills. Connect an external agent with ave mcp and review risky changes on approval cards in the app." },
        ],
      },
      {
        id: "hooks",
        h: "Hooks",
        blocks: [
          { p: "Shell scripts named pre-*.sh, post-*.sh and perm-*.sh run on PreToolUse, PostToolUse and PermissionRequest. The other events are reached only through a hooks.json configuration you have trusted. User and project hooks require approval of their current definition. Project hooks also require project trust." },
          { code: "PreToolUse  PostToolUse  PostToolUseFailure\nPermissionRequest  PermissionDenied\nUserPromptSubmit  SessionStart  SessionEnd  Stop\nSubagentStart  SubagentStop  Notification\nPreCompact  PostCompact" },
        ],
      },
      {
        id: "memory",
        h: "Memory and instructions",
        blocks: [
          { p: "Filter saved memories by kind and source, then follow related entries on the memory map. After a task, you can teach Ave a lesson to save to a skill and undo the save. Ave merges duplicate memories and retires stale ones by itself. Restore a retired memory in the memory panel, and choose the model for this in Settings → Model." },
          { p: "Keep your instructions outside the managed block in AGENTS.md in the Ave home directory. Ave refreshes that block when the build changes. Copy over any instructions you want to keep from agents.custom.md." },
        ],
      },
    ],
  },
  data: {
    slug: "data",
    title: "Data and updates",
    summary: "Find your data, check updates and document support, and see which services Ave contacts automatically.",
    sections: [
      {
        id: "layout",
        h: "~/.ave",
        blocks: [
          { p: "Ave stores feature files in subfolders of its data directory. To make a backup, copy ~/.ave. Keys and the built-in browser's data are kept apart, in the app data folder." },
          { dl: [
            ["config/ave-settings.json", "App settings"],
            ["config/settings.json", "Permission settings such as allowed folders"],
            ["secrets/", "Secret values"],
            ["plugins/", "Installed plugins and registry.json"],
            ["skills/", "Skills and their approvals"],
            ["sessions/", "Conversation sessions"],
          ] },
          { p: "Set AVE_HOME to move it." },
        ],
      },
      {
        id: "documents",
        h: "Edit documents",
        blocks: [
          { p: "You can edit workbooks on Windows. The document engine cannot convert documents on Windows yet. On Linux, the document engine is available only after Ave verifies the required filter." },
        ],
      },
      {
        id: "updates",
        h: "App updates",
        blocks: [
          { p: "Ave checks for newer versions. Choose Download, then confirm installation and restart. You can skip a version. Finish any plugin installation before installing an app update." },
          { p: "Unsigned Mac builds update manually. When Ave opens the website, download the new DMG and replace Ave in Applications." },
          { link: "download" },
        ],
      },
      {
        id: "unsigned",
        h: "Uninstalling on Windows",
        blocks: [
          { p: "Uninstalling Ave on Windows keeps your conversations, settings and other user data. Make a backup before deleting them yourself." },
          { p: "The installer creates no sandbox accounts. Accounts, groups, network filters, registry entries, state files and access rules from older installations may remain after an update or uninstall." },
        ],
      },
      {
        id: "outbound",
        h: "Connections the app opens by itself",
        blocks: [
          { p: "Besides the providers, plugins and servers you connect, the app opens a few connections of its own: the update check, the official marketplace check on GitHub, this site’s service document, and the model catalog refresh, which is on by default. These fixed sources grant plugins no additional access." },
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
