export const hostApproval = {
  ko: "요청한 격리를 사용할 수 없으면 보통 사용자가 호스트 실행을 직접 확인해야 합니다. 저장 규칙은 지원되는 실행 경로에서 격리 문제만으로 확인이 필요할 때만 재사용할 수 있습니다. 이때 Ave는 홈 폴더의 접근 권한과 현재 명령, 작업 폴더, 저장된 정책을 검증합니다.",
  en: "If requested isolation is unavailable, someone present normally has to confirm host execution. Ave can reuse a saved rule only on supported routes when isolation is the sole reason to ask. It must verify access to the Ave home folder is private and check the current command, working directory and saved policy.",
};

export const extensionApproval = {
  ko: "익스텐션 시작 승인은 셸 승인과 별개입니다. Windows에서 익스텐션을 독립적으로 시작할 때 데스크톱 동의나 정확히 같은 실행 정의에 대한 신뢰를 사용할 수 있는 경우는 제한적입니다. 확인된 MXC 준비 폴더 또는 보호된 이름 제약만 실행을 막거나, 격리가 선택 사항이고 검사 결과가 지정된 비호환 사유에 해당해야 합니다.",
  en: "Extension startup approval is separate from shell approval. For eligible independent starts on Windows, desktop consent or trust for the exact launch definition applies only if a verified MXC staging or protected-name limitation is the sole blocker, or a completed check confirms a qualifying incompatibility with optional isolation.",
};

export const enclosingRepository = {
  ko: "자체 저장소가 없는 프로젝트에서 ‘상위 저장소 포함’을 켜면, 지원되는 Windows 및 macOS 백엔드의 격리 셸은 자격 요건을 충족하고 검증을 통과한 상위 Git 작업 트리를 형제 폴더까지 읽을 수 있습니다. 쓰기는 지정된 Git 메타데이터에만 추가로 허용되며, 작업 트리에서 기존에 쓰기가 허용된 폴더 범위는 넓어지지 않습니다. 이 설정은 기본으로 켜져 있으며 권한 설정에서 끌 수 있습니다.",
  en: "For a project without its own repository, Include enclosing repository lets isolated shells read an eligible, verified enclosing Git worktree on supported Windows and macOS backends. Read access includes sibling folders. Only specific Git metadata gains write access. Existing worktree write roots stay unchanged. The setting is on by default. Turn it off in Permissions to remove this access.",
};
