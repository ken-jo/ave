export const hostApproval = {
  ko: "요청한 격리를 사용할 수 없으면 보통 사용자가 호스트 실행을 직접 확인해야 합니다. 저장 규칙은 지원되는 실행 경로에서 격리 문제만으로 확인이 필요할 때만 재사용할 수 있습니다. 이때 Ave는 홈 폴더의 접근 권한과 현재 명령, 작업 폴더, 저장된 정책을 검증합니다.",
  en: "If requested isolation is unavailable, someone present normally has to confirm host execution. Ave can reuse a saved rule only on supported routes when isolation is the sole reason to ask. It must verify access to the Ave home folder is private and check the current command, working directory and saved policy.",
};

export const extensionApproval = {
  ko: "익스텐션 시작 승인은 셸 승인과 별개입니다. Windows에서 익스텐션을 독립적으로 시작할 때 데스크톱 동의나 정확히 같은 실행 정의에 대한 신뢰를 사용할 수 있는 경우는 제한적입니다. 확인된 MXC 준비 폴더 또는 보호된 이름 제약만 실행을 막거나, 격리가 선택 사항이고 검사 결과가 지정된 비호환 사유에 해당해야 합니다.",
  en: "Extension startup approval is separate from shell approval. For eligible independent starts on Windows, desktop consent or trust for the exact launch definition applies only if a verified MXC staging or protected-name limitation is the sole blocker, or a completed check confirms a qualifying incompatibility with optional isolation.",
};
