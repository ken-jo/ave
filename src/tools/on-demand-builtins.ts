import { t } from "../i18n/index.js";

/** Builtins offered as a line rather than a definition in ordinary chat. Read the locale at registration. */
export const onDemandBuiltins = {
  bash_kill: () => ({
    when: t("be_onDemand.bash_kill"),
    searchWords: "stop terminate cancel kill background shell process job running command server build 중지 멈춰 멈추 종료 취소 끄기 꺼줘 백그라운드 프로세스 명령 빌드 돌고",
  }),
  bash_output: () => ({
    when: t("be_onDemand.bash_output"),
    searchWords: "background shell job command output status wait logs progress exit 백그라운드 명령 실행 출력 로그 진행 상태 대기 확인",
  }),
  copy_path: () => ({
    when: t("be_onDemand.copy_path"),
    searchWords: "copy duplicate file folder directory tree recursive path 파일 폴더 디렉터리 경로 전체 복사 복제 사본",
  }),
  delete_file: () => ({
    when: t("be_onDemand.delete_file"),
    searchWords: "delete remove erase file workspace 파일 삭제 지워 지우기 제거 작업공간",
  }),
  memory_read: () => ({
    when: t("be_onDemand.memory_read"),
    searchWords: "memory memories saved remembered recall read complete full detail excerpt note entry id 기억 메모 저장 읽어 원문 전문 전체 내용 자세히 항목",
  }),
  memory_search: () => ({
    when: t("be_onDemand.memory_search"),
    searchWords: "memory memories recall search find list saved preferences project 기억 메모 검색 찾기 찾아 저장 목록 선호",
  }),
  memory_write: () => ({
    when: t("be_onDemand.memory_write"),
    searchWords: "remember memory save update correct preference durable fact note 기억해 기억 저장 수정 정정 메모 선호 기록",
  }),
  multi_edit: () => ({
    when: t("be_onDemand.multi_edit"),
    searchWords: "replace change edit several batch multiple together same file places occurrences substitutions 한꺼번에 한번에 동시에 여러 군데 일괄 교체 바꿔 수정 치환 단번에 부분",
  }),
  request_plugin: () => ({
    when: t("be_onDemand.request_plugin"),
    searchWords: "extension plugin integration enable select use request activate access connect available enabled 확장 플러그인 익스텐션 선택 요청 신청 사용 연결 활성화 켜줘 불러",
  }),
  routine_schedule: () => ({
    when: t("be_onDemand.routine_schedule"),
    searchWords: "schedule reminder remind later daily weekly monthly morning tomorrow weekday weekend monday tuesday wednesday thursday friday saturday sunday every repeat recurring notification digest 자동 예약 알림 알려줘 리마인더 루틴 정기 매일 매주 매달 매월 마다 주기 반복 평일 주말 월요일 화요일 수요일 목요일 금요일 토요일 일요일 내일 아침 저녁 오전 오후 퇴근",
  }),
  skill_list: () => ({
    when: t("be_onDemand.skill_list"),
    searchWords: "skills list available installed browse search catalog find show 스킬 기술 기능 사용 가능 설치 목록 종류 어떤 찾아 보여줘 나열",
  }),
  skill_read: () => ({
    when: t("be_onDemand.skill_read"),
    searchWords: "skill read bundled resource reference asset file attachment 스킬 자료 리소스 파일 첨부 참고 읽기",
  }),
  web_search: () => ({
    when: t("be_onDemand.web_search"),
    searchWords: "web internet search online sources current latest news information 웹 인터넷 검색 온라인 출처 최신 뉴스 자료 정보 찾아",
  }),
};
