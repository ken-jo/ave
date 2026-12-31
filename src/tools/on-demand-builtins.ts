import { t } from "../i18n/index.js";

/** Read the locale when a builtin's catalog line is created. */
export const onDemandBuiltins = {
  bash_kill: () => ({
    when: t("be_onDemand.bash_kill"),
    searchWords: "stop terminate cancel kill background shell process job running command server build 중지 멈춰 멈추 종료 취소 끄기 꺼줘 백그라운드 프로세스 명령 빌드 돌고",
  }),
  memory_read: () => ({
    when: t("be_onDemand.memory_read"),
    searchWords: "memory memories saved remembered recall read complete full detail excerpt note entry id 기억 메모 저장 읽어 원문 전문 전체 내용 자세히 항목",
  }),
  memory_write: () => ({
    when: t("be_onDemand.memory_write"),
    searchWords: "remember save update correct memory memories preference fact durable long-term 기억해 기억 메모 저장 수정 고쳐 선호 설정 장기",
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
    searchWords: "skill bundled attachment resource reference asset resourcePath 스킬 첨부 번들 자료 리소스 참고 참조 에셋",
  }),
};
