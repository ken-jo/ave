# Ave permission decision tree

This file is the single source of truth for permission decisions. Implementers and reviewers of any change to permission classification, approval cards, the reviewer, hooks or headless behaviour must read it and keep the code in this order. A change to this tree needs an owner decision.

A new owner sentence names the sentence it replaces, and that one is removed in the same commit. If it replaces none, the commit message says so. Reasons, comparisons and PR numbers belong in the commit message. Mechanics belong in the owning document; the mechanics behind this file are in [Permission Policy Design](permission-policy-design.md#details-of-the-decision-tree) unless an entry links elsewhere. Where an entry here leaves out a condition that the text it links to names, that condition holds too; where the two contradict each other, this file decides.

Korean sentences and quoted sentences are the owner's words. The English text around them explains.

## Outcomes and unknowns

The tree was approved on 2026-10-29. The five outcomes, the unknown rule and the single no-confinement floor are the owner decision of 2026-11-25.

| Outcome | Meaning | Applies when |
|---|---|---|
| allow | Runs with no human. The evidence is a rule, the mode, the tool kind or a verified ordinary host read. | The effect is known and already granted. |
| contained (`sandbox-auto` in the code) | Runs with no human, because a proven container encloses its file, network and process effects. | Containment evidence exists for this launch. |
| ask (normal card) | A human, or a delegate the user set up (rule, mode, reviewer), may answer. Any scope may remember the answer. | The effect is known or bounded but not yet granted, or the effect is unknown (U1). |
| ask-human (질문†, `ask-forced` in the code) | Only a present human answers: this time only, no reviewer, no allow-mode pass, no memory, deny when headless. The exceptions are listed under [Floors that offer more than once](#floors-that-offer-more-than-once). | A floor: the action touches a boundary directly, or confinement cannot be proven (U2). |
| deny | Does not run. Nothing in this session changes it. The reason names the fix. | A deny rule, an admission failure, or Ave cannot judge (U3). |

Unavailable is a state, not an outcome. A confinement capability is ready, checking or unavailable (with a reason). A state never runs anything by itself and never silently substitutes another route. It resolves to contained on another proven route, to ask-human, or to deny, by the unknown rule:

- **U1, unknown effect** (a dynamic path, an unresolved working directory, an unknown destination class): ask. Never allow or contained. On the host route, where the effect may be a 질문† target, the ask is raised to ask-human for PowerShell on the Windows host plan; other host shells ask an ordinary ask. Inside a container it stays an ordinary ask. The one deny: on the Windows container route an attended PowerShell command with a dynamic path is denied before the card (`contained-dynamic-path`), because the tool would refuse it after consent. An attended contained read whose path variables all resolve to literal, ordinary project paths skips that denial, if the launch carries a complete read-deny scan (owner decision 2026-12-23 for a folder that the read-deny scan denies as a whole: it is not walked and stays unreadable). Conditions: [details](permission-policy-design.md#unknown-operands-in-powershell).
- **U2, unknown boundary** (confinement was requested but cannot be proven for this start): the [no-confinement floor](#no-confinement-floor). An explicit per-server requirement for stdio MCP confinement stays pending while checking and refuses when that boundary cannot be proven. A human answer cannot waive the requirement.
- **U3, unknown judge** (owner decision 2026-11-24; the policy store is unreadable, a helper is silent, an identity probe failed or changed, evidence is missing): deny or refuse, with the fix named. No approval, session grant, rule, reviewer or mode waives it. One case is the boot category helper-unavailable (the privacy helper did not answer): host shells and host hooks are denied, and so is a confined shell whose home denies were skipped or could not be applied without that helper; no extension is offered a start without isolation; the notice tells the user to restart Ave. A capability that is still checking is pending, not an error.
- A budget (analysis size, fork count, time) may only turn an outcome into ask or refuse, never into allow.

## The tree

Nodes and edges are in decision order. Lists behind a label are under [Definitions](#definitions).

```mermaid
flowchart TD
  S["로컬 또는 본인 계정·인증·세션 연결된 원격 사용자의 도구 호출"] --> T{"입력 출처·봉투 검증 (로컬·원격 동일)"}
  T -->|"위조 출처·봉투 불일치"| DENY
  T -->|통과| H{"입장 검사 · 본인 계정 일치·인증·세션 연결 · 훅 · deny 규칙"}
  H -->|차단| DENY["거부"]
  H -->|신뢰한 훅 입력 변경: 전체 결정 재시작, 최대 3회| T
  H -->|"통과 (무인 실행: 격리 증명·봉투 존재 포함)"| F{"Windows 확장 시작이 검증된 MXC 스테이징·보호 이름 제약 또는 완료된 프로브로 증명된 플랫폼 비호환(격리 선택 사항)에 해당?"}
  F -->|"판정 불가 (U3)"| DENY
  F -->|예| WT{"해당 제약만 차단 · 독립 확장 시작 · 로컬 데스크톱 소유자 참석 · 호스트 시작 적격?"}
  WT -->|아니오| DENY
  WT -->|예| WTRUST{"정확한 정의와 일치하는 유효한 신뢰 기록?"}
  WTRUST -->|확인 불가| DENY
  WTRUST -->|예| WLIVE
  WTRUST -->|"없음 · 불일치 · 철회"| WASK["로컬 데스크톱 질문 · 이번 한 번 실행 / 이 정의 신뢰 / 거부"]
  WASK -->|"로컬 데스크톱 소유자: 이번 한 번 실행 · 이 정의 신뢰"| WLIVE
  WASK -->|"거부 · 사람 없음 · 취소"| DENY
  F -->|"해당 없음"| FF{"질문† 대상? 보호 경로 · 위험 삭제 · 탈출 · 다른 주체 턴 · 셸 분석 한도 초과 · 격리 미증명 바닥"}
  FF -->|"그 외 질문†"| ASKF["질문† = ask-human (이번 한 번, 사람 없으면 거부; 더 오래 허용할 수 있는 카드는 정의에)"]
  FF -->|"적격 셸·호스트 훅·에이전트 터미널 명령 · 사람 있음 · 격리 미증명 바닥만 적용 · 부팅 홈 보호 확인 · 정확히 일치하는 저장된 호스트 규칙: 바닥 통과"| UN
  FF -->|"사람 없음 · 적격 Windows Git Bash · 격리 미증명 바닥만 적용 · 저장된 프로젝트 정확/토큰 접두사 규칙 일치 · 실행 직전 재확인"| ALLOW
  FF -->|"사람 없음 · 적격 Windows Git Bash · 저장된 프로젝트 규칙 불일치 · 한 번 알림"| DENY
  FF -->|"Windows Git Bash · 로컬 사람 또는 본인의 원격 연결 · 격리 미증명 바닥만 적용 · 부팅 홈 보호 확인 · deny·ask 규칙 없음 · 비오염 입력의 프로젝트 안 리터럴 pwd/echo 또는 검증된 git 읽기, 또는 이 대화에서 허용한 같은 명령·방언·cwd·경로(다른 주체 턴 바닥도 통과)"| ALLOW
  FF -->|아니오| UN{"예약이 시작한 템플릿 실행의 단계 세션?"}
  UN -->|아니오| U{"사용자 소유 브라우저 · 호스트 터미널?"}
  U -->|아니오| R{"ask / allow 규칙 · 기억된 승인 (이번 실행 허용 · 같은 출처의 사이트 허용 포함)"}
  U -->|예| UH{"사람 있음?"}
  UH -->|아니오| DENY
  UH -->|예| UX{"명시 ask 규칙 · 유출 신호?"}
  UX -->|예| ASK
  UX -->|아니오| UC{"세션 공통 선택 1개 (owner decision 2026-11-02)"}
  UC -->|모두 허용| ALLOW
  UC -->|"모두 질문 (기본값)"| ASK
  UC -->|오토| UL{"논리적 일관성 검토"}
  UL -->|low| ALLOW
  UL -->|"불확실 · 오류 · 중단"| ASK
  R -->|ask| RA{"응답할 사람 있음?"}
  RA -->|아니오| DENY
  RA -->|"예 · 이 대화에서 동일 호출 승인됨"| ALLOW["허용"]
  RA -->|"예 · 승인 없음"| ASK
  R -->|"ask 없음 · 응답할 사람 없는 일반 호스트 셸"| RH{"현재 저장된 허용 규칙과 일치 · 실행 직전 재확인?"}
  RH -->|"예 · 또는 허용 모드의 평범한 git 작업과 새 저장소 만들기 (owner decision 2026-12-25)"| ALLOW
  RH -->|"아니오 · 한 번 알림"| DENY
  R -->|"그 외 · allow"| ALLOW
  R -->|"그 외 · 없음"| K{"도구 종류"}
  K -->|"읽기 · readOnly MCP (서버·플러그인)"| ALLOW
  K -->|"설치한 확장의 화면이 부른 그 확장 자신의 도구 · 되돌릴 수 없다고 적지 않음 (owner decision 2026-12-24)"| ALLOW
  K -->|"비밀 파일 읽기 · 그 외 MCP · 네트워크"| Q
  K -->|"파일 쓰기 (비밀 파일 포함)"| W{"프로젝트 안 + 되돌리기 가능?"}
  W -->|"예 (기본은 대화 턴과 대화를 위한 하위 에이전트, 2026-12-25)"| ALLOW
  W -->|"아니오 (밖이면 카드 1장)"| Q
  K -->|셸| SB{"활성 샌드박스 안 + 미검증·파괴 신호 없음? (3 OS 기본 켜짐)"}
  SB -->|"예 (기본은 대화 턴만, 2026-12-11)"| AUTO["격리 실행 (contained)"]
  SB -->|"아니오 · 일반 호스트 셸"| VR{"응답할 사람이 있고 검증된 로컬 읽기?"}
  VR -->|"예 · 허용 모드 외"| ALLOW
  VR -->|"아니오 또는 허용 모드"| Q
  SB -->|"아니오 · 그 외"| Q
  SB -->|"아니오 · 로컬 사람 또는 본인의 원격 연결 · 프로젝트 안 리터럴 pwd/echo 또는 이 대화에서 허용한 같은 명령"| ALLOW
  Q{"모드 · 사람"}
  Q -->|허용 모드| ALLOW
  Q -->|"기본 · 사람 있음"| ASK["질문"]
  Q -->|auto| RV{"리뷰어"}
  Q -->|"기본 · 사람 없음: 모델에 알림"| DENY
  RV -->|"low · medium"| ALLOW
  RV -->|"high"| MC{"모델 선택"}
  MC -->|"거절 수용"| DENY
  MC -->|"사용자 명시 허용 근거로 재요청 (1회)"| RR["근거 보강: 모델 사유 + 사용자 발언 + 호스트 사실"]
  RR -->|재심사| RV
  MC -->|"사용자에게 카드 요청"| ASK
  RV -->|"재요청 뒤 high · 오류 · 3연속 / 턴 20회 거부 뒤"| ASK
  ASK -->|"승인 (내부 스킬·훅 카드 포함)"| LIVE{"응답·실행 직전 본인 계정·세션·권한 유효?"}
  ASK -->|"사람: MEDIUM 재판정 · 동일 입력 기억"| EA{"정적 경로 미선언 HIGH · 호스트 근거 · EA 적격?"}
  EA -->|"예: 선택한 범위에 동일 입력 저장"| LIVE
  EA -->|"아니오: 실행·저장 거부"| DENY
  LIVE -->|예| ALLOW
  LIVE -->|아니오| DENY
  WLIVE{"실행 직전 승인된 정의 확인 · 일회용 시작 권한 확인"}
  WLIVE -->|"재확인 실패: 변경 · 확인 불가 · 차단 · 취소"| DENY
  WLIVE -->|"재확인 통과 · MXC 격리 증명"| AUTO
  WLIVE -->|"정의 일치: 일회용 시작 권한 사용"| WHOST["격리 없이 실행 (데스크톱 사용자 권한)"]
  ASK -->|"거절 · 사람 없음 · 부재 중 자동 스킵(옵션)"| DENY
  ASKF -->|승인| LIVE
  ASKF -->|"거절 · 사람 없음"| DENY
  ALLOW -.->|"허용된 위임·루틴 생성 · 승인된 업무 계획 · 확정된 템플릿 버전(그래프 해시) + 생성 후 실행 · 버전·그래프 해시에 결속된 예약 연결: 그 실행의 단계 자식만"| CHILD["독립 세션: 부모 원격 권한 미상속"]
  CHILD --> H
  ALLOW -.->|"허용된 단계의 하위 에이전트 생성 (단계가 켠 경우, 깊이 1만)"| GC["단계 하위 에이전트: 단계의 승인 표면 상속 · 카드에 단계·하위 에이전트 표시 · 재생성 불가"]
  GC --> H
  H -->|"무인 실행인데 격리 미증명 · 봉투 없음"| DENY
  FF -->|"예 · 예약이 시작한 실행의 단계 세션: 묻지 않고 거부"| DENY
  UN -->|예| EV{"봉투 안? (도구·경로·도메인·명령, 그래프 해시에 결속)"}
  EV -->|"밖 · ask 규칙 · 유출 신호 · 사용자 소유 표면 · 호스트 셸"| DENY
  EV -->|안| KU{"도구 종류 (무인)"}
  KU -->|"단계 작업공간·readRoots 읽기"| ALLOW
  KU -->|"단계 작업공간 쓰기 + 되돌리기 가능"| ALLOW
  KU -->|"샌드박스 셸, 미검증·파괴 신호 없음"| AUTO
  KU -->|"샌드박스 셸 미검증·파괴 신호 · 봉투에 선언된 도구"| RVU{"리뷰어 (좁히기만)"}
  KU -->|"봉투 도메인으로의 샌드박스 연결 (로컬·사설망 제외)"| ALLOW
  KU -->|"호스트 실패 보고 (자기 단계 종료만)"| ALLOW
  RVU -->|"low · medium"| ALLOW
  RVU -->|"high · 오류 · 차단기"| DENY
  XS["외부 앱 제어 요청 (로컬 API · CLI · MCP)"] --> XA{"앱 명령 표에 있는 명령?"}
  XA -->|"없음 · 앱에서만 (거부 목록)"| DENY
  XA -->|"읽기 · 되돌릴 수 있는 쓰기"| ALLOW
  XA -.->|"메시지 보내기: 에이전트 턴 시작, 그 턴의 도구 호출은 S 부터"| S
  XA -->|"승인 명령: 권한 모드 변경"| XM{"기존 권한 모드 변경 카드 (변경 없음)"}
  XM -->|승인| ALLOW
  XM -->|"거절 · 시간 초과 · 사람 없음 · 취소 · 다른 카드 대기 중"| DENY
  XA -->|"위험 변경 (보관 · 삭제 · 제거 · 플러그인 끄기/제거)"| XD{"질문 표면 있음 · 호출자 연결 유지?"}
  XD -->|"아니오"| DENY
  XD -->|예| ASKF
  ASKF -->|"이번만 허용 (외부 앱 제어)"| XLIVE{"실행 직전 대상 동일?"}
  XLIVE -->|예| ALLOW
  XLIVE -->|아니오| DENY
  classDef allow fill:#d4f7d4,stroke:#2a2,color:#123
  classDef sbx fill:#e3f4f4,stroke:#2a8a8a,color:#123
  classDef ask fill:#fff3c4,stroke:#c90,color:#321
  classDef rev fill:#dbe8ff,stroke:#36c,color:#123
  classDef deny fill:#ffd6d6,stroke:#c33,color:#311
  class ALLOW allow
  class AUTO sbx
  class ASK,ASKF,WASK,XM ask
  class WHOST allow
  class RV,RR,MC,UL rev
  class RVU rev
  class DENY deny
```

## Who asks when

Three modes: 기본 / Default (stored `strict`, new installs), auto, and 허용 / Allow. A stored `default` (the former 쓰기 허용) is read as `strict` and written back once; any other unknown stored mode is refused as a corrupt policy file. Modes are behaviour, not labels: each column matches the equivalent mode of the reference hosts, Codex, Claude Code and OpenCode (owner clarification 2026-10-30).

With nobody there, a cell that would ask denies, except where a row says otherwise. Auto reviews only eligible ordinary asks. An explicit ask rule and an ask-human floor go directly to a human, in every mode; headless requests on those branches are denied.

| Action | 기본 | auto | 허용 | Notes |
|---|---|---|---|---|
| file read (non-secret) | allow | allow | allow | |
| secret-file read | ask | reviewer | allow | |
| in-project write/edit/delete (checkpoint available) | allow in a chat turn and in a sub-agent that works for the conversation; a routine turn asks | allow | allow | owner decisions 2026-12-11 and 2026-12-25; nobody there: W3 |
| outside-project write | ask (one card with folder grant) | reviewer | allow | owner "질문 1회" |
| known-safe read-only shell (ls, cat, git status/diff/log, rg…, as the read-only classifier defines it) | allow | allow | allow | |
| other sandboxed shell, incl. file-changing commands inside the project (mkdir/mv/cp/rm/build/test) | contained in a chat turn; a routine turn asks | contained | contained | owner decisions 2026-12-11; nobody there: W2 |
| sandboxed shell with an unproven/destructive signal | ask | reviewer | allow (unless 질문†) | Also a command that exceeds the 16-fork cd budget: an ask, never a deny (owner decision 2026-11-25). |
| PowerShell analysis cannot check a saved PowerShell deny rule | deny | same | same | Refused at admission with `shell-analysis-limit`, before ask, allow or remembered rules are read. An earlier admission result or conclusive deny takes precedence. |
| shell command that reaches the analysis-limit floor | ask-human | same | same | One-time only: no session waiver, no rule pass. The card shows the full command and the unchecked-part notice. |
| PowerShell statement using provider-qualified variable notation | deny | same | same | `${X:…}` or `$X:…`, read or write, also the splat `@X:`. Unsupported structure on every route, refused before any card, naming the cmdlet form to use. Exempt are only `env`, `variable` and the scope modifiers `global`, `local`, `script`, `private`, `using` and `workflow`; a script that also changes a PSDrive refuses these too. New-PSDrive (ndr, mount) and alias definitions (Set-Alias, New-Alias, Import-Alias) are refused the same way. A standalone Remove-PSDrive (rdr) takes the protected-path floor; a name or input Ave cannot read takes the analysis-limit floor. Conditions: [forms](permission-policy-design.md#powershell-variable-notation). |
| verified ordinary host read | allow without a card | allow before review | already allowed | After admission, floors and rules: an attended host shell command whose native launch, local inputs and live binding are proven read-only; recorded as `verified-host-read`. Without the proof the ordinary mode decides. Git reads differ by platform: on Windows (owner decision 2026-12-07, "이 PR에서 검증 구축") the folder must be inside the project; on macOS and Linux, reads from linked checkouts keep the permission card. On the Windows Git Bash plan they pass the no-confinement floor only with verified Ave home privacy at boot. PowerShell git reads still ask. Conditions: [forms, installation proofs, drive and version](permission-policy-design.md#verified-git-reads). |
| literal `pwd` or `echo` in the project root, or PowerShell `pwd`/`Get-Location`/`echo`/`Write-Output` on a pinned startup | allow without a card | same | already allowed | Attended here or over the owner's remote connection. On the Windows Git Bash plan only with verified Ave home privacy at boot. Every 질문† applies; of the no-confinement floor only that plan is passed. See "In-project read-only shells". |
| shell command allowed for this conversation (same text, dialect, physical cwd and route, on broker routes also the workload instance and guest cwd) | allow without a card | same | same | See "The conversation allow". In memory only, no rule. Of the 질문† it passes only the no-confinement floor on the Windows Git Bash plan, with verified Ave home privacy at boot, and the other-principal floor (see "What was allowed for the conversation stays allowed"). |
| host shell (sandbox off, or isolation turned off for this conversation on macOS and Linux) / explicit host request on a host whose backend is ready | ask (prefix rule savable) | reviewer | allow (unless 질문†) | A saved host rule that exactly matches the command passes an ordinary explicit host request. The Windows Git Bash plan uses the no-confinement floor instead. |
| builtin browser in agent-opened tab | tool use allow; new origin asks (this site / any site) | same | same | headless denies; see "Agent browser sites" |
| network / web fetch | ask | reviewer | allow | An attended fetch to an origin the agent browser was allowed for this conversation passes at `R`. |
| MCP readOnlyHint (server or plugin) | allow | allow | allow | owner "우리도 맞춰" |
| own tool of an installed extension, called by its own page, not declared irreversible | allow | allow | allow | owner decision 2026-12-24 |
| MCP other | ask (remember per tool) | reviewer | allow | owner "클로드에 맞춰" |
| 질문† targets: protected path, critical delete, project escape, other-principal turn | ask-human | ask-human (no reviewer) | ask-human | "보호 파일, 위험한 삭제, 프로젝트 밖으로 나가는 링크는 매번 한 번만 허용한다. 다른 주체의 내용이 섞인 차례도 한 번만 허용하지만, 이번 대화 동안 이미 허용한 것과 파일만 읽은 뒤의 폴더 밖 수정은 예외다." (owner decision 2026-12-25) |
| no-confinement floor for shell, host hook and agent terminal commands, including explicit host requests | ask-human: once, or this session when it is the only 질문† (Git Bash: this command for this conversation) | same (no reviewer) | same | See [No-confinement floor](#no-confinement-floor). |
| Windows, macOS or Linux extension start with optional confinement and no confinement backend, incl. a start whose backend readiness deadline expired | ask-human once per start when an attended session exists | same (no reviewer) | same | owner decisions 2026-11-25 and 2026-11-27; see "Extension starts" |
| Independent local stdio MCP start with an explicit per-server route | explicit on: contained with proven holder, pending while checking, otherwise refuse; explicit off: current exact local desktop owner choice and live owner check, otherwise deny | same | same | After H and before the optional extension-start exceptions. No explicit host route for remote, headless or scheduled starts. |
| Independent Windows extension start blocked solely by the verified MXC staging or protected-name limitation, or by a proven platform incompatibility with optional isolation | exact local desktop question or valid trust receipt for the exact launch definition | same (no reviewer) | same | Headless, scheduled and remote starts deny; see "Windows trusted host extension starts" |
| explicit user ask rule | ask the human; headless denies | same | same | Before mode, reviewer, allow rules, remembered approvals and tool kinds; after admission, deny rules and floors. Offers once, this conversation (same invocation, in memory) and deny. The rule itself changes only in Settings. |
| headless ordinary host shell | saved allow and live launch check; otherwise deny with one notice | same | same; with isolation off, everyday Git work, proven Git reads and a new repository need no saved allow (owner decision 2026-12-25) | owner decision 2026-12-07. Mode, reviewer, read-only proof and remembered grants do not answer it, except as "Git work in Allow mode without a person" says. The notice names the cause and the way to run it attended. A forced floor still denies, except the saved project rule on the Windows Git Bash plan (exact or literal token prefix, live launch evidence). Routine turns and automated continuations use this row. A template stage, its descendants and a user-owned surface stay denied even with a saved rule. A bound remote controller counts by the same attendance checks. |
| headless (no human), anything that would ask | deny + "do not retry" | same (the reviewer still decides first; a fallback to ask → deny) | n/a | The denial names its cause and what the user can do, one reason code per cause; "do not retry" appears only on the no-approver and unattended denials. No deferred approval: recently denied is history, and a rerun by the user is a new decision. |
| W2 headless contained Bash or PowerShell | allow a proven read-only command that chat runs without a card | also contain a command that passes the chat containment check without unproven or destructive effects | same | owner decision 2026-12-07. Admission, deny and ask rules and floors come first. Operands stay inside the approved project roots, in both spellings. Deny when confinement is unproven, a card would be needed, or an operand touches a secret, protected name, Ave home or outside path. |
| W3 headless `write_file`, `edit_file`, `multi_edit` or `apply_patch` | allow with a matching saved project Edit rule or persistent project approval covering the exact target path set | same | allow without a saved grant (owner decision 2026-12-24) | owner decision 2026-12-07. Admission, deny and ask rules and floors come first. Both spellings of every target stay inside approved project roots and clear of secrets, instruction files, protected names and Ave home (a stage's own workspace excepted). A tainted turn or a link out denies; in 허용 a file read alone does not taint. Otherwise deny with `no-approver`. A checkpoint, automatic review and conversation approval supply no grant; persistent approvals are rechecked before the write. |
| unattended template stage (schedule-started run) | inside the envelope and any required isolation profile: W2 for native shells, W3 for file edits; other eligible envelope calls allow, contain or review (deny only); everything else denies with "do not retry" | same, with W2 using the chat mode | same, with W2 using the chat mode; W3 needs no saved grant for a file edit inside the envelope (owner decision 2026-12-24) | An all-read-only version has envelope-bound local reads only, plus the host run-failure report tool. The mode is the one at the time of the call. See "Unattended lane". |

## Owner decisions in force

### Conversations, modes and files

- **Work in the project folder (기본; owner decision 2026-12-11):** "코덱스에 맞춤. 작업폴더로 이미 설정되었으니 추가권한문의 없이 수행할 것". In a chat turn the user sent, a restorable write inside the conversation's working folder or project roots (`W`) and a contained shell command (`SB`) run without a card. Everything else keeps its card: outside-project writes, network and web fetch, the host shell, the no-confinement floor and every 질문† target. A routine turn (scheduled, or run under owner-away authority) still asks for that work, live or not ("대화 턴만 (권장)"). The three modes: "3개로 합치기". Without a person, 기본 keeps its headless rows (W2 read-only, W3 saved grant); auto and 허용 also contain in-folder work then.
- **Tainted project read (owner decision 2026-12-06):** in a turn that carries file-content taint, a built-in `read_file`, `grep_files` or `list_files` call inside an approved project root takes the ordinary decision instead of the other-principal floor. Conditions: [reading and working after outside content](#reading-and-working-after-outside-content).
- **Work after reading (owner decision 2026-12-24, "모든 대화에 적용"):** "사용자가 보낸 대화나 본인 컴퓨터가 맡긴 일에서는 파일을 읽었다는 이유만으로 다시 묻지 않는다. 작업 폴더 안의 되돌릴 수 있는 파일 수정과 격리된 명령은 읽기 전과 같은 규칙을 따른다. 웹, 외부 도구, 다른 에이전트에서 온 내용이 섞인 차례와 보호 파일, 폴더 밖, 네트워크, 격리되지 않은 셸은 지금처럼 묻는다." Conditions: [reading and working after outside content](#reading-and-working-after-outside-content).
- **Editing outside the folder after a read (owner decision 2026-12-24):** "파일을 읽은 뒤 작업 폴더 밖의 파일을 고칠 때 묻는 카드에서도 '이번 대화 동안 허용'을 고를 수 있다." The floor stays, so the person answers this card and no reviewer does. It offers once and this conversation, never always, for creating or editing a file where the turn's own file reads are the only reason the card is forced. In a folder that is always allowed the answer covers that file; elsewhere it covers the folder. A deletion, a protected or a secret file keeps the card for once.
- **What was allowed for the conversation stays allowed (owner decision 2026-12-24):** "아니 이번세션에 허용으로 가는게 맞겠어. 승인요청을 위험회피나 전가 수단으로 쓰지마. 경험은 동일해야해." In one sentence (owner decision 2026-12-25): "이번 대화 동안 허용한 폴더, 파일, 명령은 파일이나 웹, 확장의 내용을 읽은 뒤에도 다시 묻지 않는다. 격리되지 않은 명령도 같다. 아직 허용하지 않은 명령, 새 네트워크 접속, 다른 에이전트가 보낸 메시지가 섞인 차례는 지금처럼 묻는다." A command counts as allowed only in its exact text. An isolated command that nobody allowed yet can be allowed for the conversation after file reads too, not after web or extension content.
- **Sub-agents of a conversation (owner decision 2026-12-24):** asked "대화에서 '이번 대화 동안 허용'한 폴더와 파일은 그 대화가 부른 도우미 에이전트도 다시 묻지 않고 고치게 할까요?", answered "고치고". The conversation's answers about folders, files and commands hold for a sub-agent that such a turn started, for as long as they hold there; after web or extension content they still hold for its file writes. What the person answers for the conversation on the sub-agent's card is the conversation's answer; if that conversation is no longer open, it stays with the sub-agent. The sub-agent begins with the content that the turn that started or continued it held, and asks where that turn's own call would. After it only read files, it works and asks like the conversation's own turn after a read, isolated commands included, unless the turn that started or continued it held other content than its own file reads. Its card offers what the conversation's own card would. Helpers of another computer, a phone, a schedule or a template get none.
  - Edits (owner decision 2026-12-25): "대화를 위해 일하는 하위 에이전트가 작업 폴더 안에서 되돌릴 수 있게 고치는 것도 대화가 직접 고칠 때처럼 묻지 않는다."
  - Reports (owner decision 2026-12-25): "대화를 위해 일하는 하위 에이전트가 파일만 읽고 보고한 내용은 대화가 파일을 읽은 것과 같이 다룬다." The host's record of the helper's turn decides, not the report; a helper that was continued and a report from before a restart count as another agent. The answer that a helper started holds nothing of it. Memory writes stay held as after any report.
  - No isolation (owner decision 2026-12-25): "격리 없이 실행을 허용한 것은 도우미에게 이어지지 않는다."
- **Reading in Allow mode (owner decision 2026-12-24):** "허용 모드에서는 파일을 읽었다는 이유만으로 묻거나 거부하지 않는다. 사람이 없는 실행과 격리되지 않은 명령도 읽기 전과 같은 규칙을 따른다. 웹, 외부 도구, 다른 에이전트에서 온 내용이 섞인 차례와 보호 파일은 지금처럼 다룬다."
- **File edits in Allow mode without a person (owner decision 2026-12-24):** "허용 모드에서는 사람이 없어도 작업 폴더와 허락한 폴더 안의 파일 수정을 저장된 승인 없이 한다. 보호 파일과 비밀 파일은 지금처럼 거부한다."
- **A new repository in Allow mode (owner decision 2026-12-24):** "허용 모드에서는 아직 저장소가 없는 폴더에 새 저장소를 만드는 일을 묻지 않는다. 이미 있는 저장소의 보호 파일은 지금처럼 묻는다." A folder the same command removes first counts as one without a repository, and the ordinary Git work in the repository just made follows it.
- **Everyday Git work in Allow mode (owner decision 2026-12-24):** "허용 모드에서는 이미 있는 저장소에서도 담기, 커밋, 브랜치, 병합, 받기, 올리기와 작성자 이름·메일 설정을 묻지 않으며, 사람이 없어도 같다. 훅과 그 밖의 설정, 기록을 지우거나 덮어쓰는 git 명령은 지금처럼 묻는다."
- **Git work in Allow mode without a person (owner decision 2026-12-25):** "허용 모드의 평범한 git 작업과 새 저장소 만들기는 예외다." The exception is to the saved rule that the row "headless ordinary host shell" asks for. It holds on a computer whose isolation is off, for a command made only of the Git work that "Everyday Git work in Allow mode" and "A new repository in Allow mode" let pass, of Git reads that Ave's read checks accept (`git status`, `git diff`, `git log`), alone or in the same line, and of `cd`; any other command in it needs the saved rule.
- **A refusal without an approver goes back to the model (owner decision 2026-12-24):** "승인할 사람이 없어 거부된 호출은 이유와 함께 모델에게 돌려주고, 차례는 계속된다. 같은 호출은 다시 시도하지 않는다."
- **Owner away:** the card waits. The default is unlimited; an optional auto-skip after N minutes denies.
- **Safety filter:** 안전 필터: 모델에 전달되는 도구 결과를 숨기거나 표시할 뿐, 어떤 권한 결정도 바꾸지 않는다.
- **Memory:** what a turn with outside content may do with memory, and which notes enter prompts, is in [architecture.md](architecture.md#memory) (owner decisions 2026-12-21). It changes no permission decision.
- **Skill memory (owner decision 2026-11-27):** at a host-verified task or session completion, the live, default-on setting authorizes one tool-free review and atomic, ledgered activation only in Ave's managed store, for the verified skill and project, while the owner's attended authority is current. Headless and scheduled completions only stage for later owner review. It grants tools and user-file writes nothing.

### Shell and isolation

- **Shell default (owner decision 2026-11-02):** the shell sandbox is on by default on every supported desktop platform; an explicit stored false stays false. Only active isolation counts as sandbox evidence. Turning it on without an available backend warns visibly and claims no confinement. Agent typing into the user's terminal follows the shared surface choice.
- **Conversation host route (owner decision 2026-12-03):** on macOS and Linux the person at the desktop, by a local gesture, may turn isolation off for one conversation's command blocks. Its bash and powershell calls are then planned as host shells; every rule, mode, floor and denial keeps its order and meaning. The choice answers no card and passes no floor. It is in memory for that conversation only, never saved, never inherited by children, stage sessions, hooks or extensions, and ends with the conversation or when Ave restarts. It is unavailable while the sandbox is forced on by the environment or Ave home trust is pending. The card and the command block name the route each command took.
- **In-project read-only shells and the conversation allow (owner decision 2026-12-07, "레퍼런스 수준"):** both need an attended turn at this computer or over the owner's remote connection (no other remote controller, no owner-away run), no deny or ask rule, no rule-analysis ask, no exfiltration signal, no secret read, no unproven path, no analysis limit and no manual rerun. No 질문† may apply except the no-confinement floor on the Windows Git Bash plan, and that only with verified Ave home privacy at boot, and, for a command already allowed for the conversation, the other-principal floor. On any other fallback from a requested sandbox to the host, `pwd` and `echo` get the forced card too, and it offers no conversation allow. A literal `pwd` or `echo` runs without a card when the input holds no outside content, its physical folder is inside the project and outside the Ave home (owner decision 2026-12-25: "프로젝트 없는 대화의 기본 작업 폴더는 그 대화의 프로젝트 폴더로 본다." That folder is `workspace` in the Ave home; the rest of the Ave home stays outside), and no shell startup variable is set; any expansion, redirection, assignment or compound asks. PowerShell needs a pinned startup. Conditions: [exact forms](permission-policy-design.md#in-project-read-only-shells-and-the-conversation-allow).
- **The conversation allow:** an eligible shell card that has no session allow of its own offers "이번 대화 동안 허용 / Allow for this conversation". It covers the exact command text, dialect, physical folder and route. A command with an unresolved path or executed word, a project escape, a secret, a destructive or sensitive form, a forced one-shot card or a code-running builtin keeps the once-only card; one such part keeps a whole compound once-only. Stage sessions and other conversations do not inherit it. Conditions: [exact forms](permission-policy-design.md#in-project-read-only-shells-and-the-conversation-allow).
- **File patterns (owner decision 2026-12-25):** `ls *.txt`처럼 폴더가 분명한 파일 패턴은 그 폴더의 파일로 본다. 읽기는 모드의 평소 답을 따르고, 지금 묻는 삭제·이동·덮어쓰기는 계속 묻는다. 보호된 이름과 맞을 수 있으면 그 이름처럼 다룬다. So the target of such a pattern is no unknown effect (U1). This covers Bash operands, a Bash loop over a pattern, and the path of a PowerShell cmdlet, but not a pattern in the folder part (`cat fak*/x`), a loop over folders (`for d in fak*; do cat "$d/x"; done`, answered as `cat fak*/x`), a command's output as an operand, or a redirect.
- **Deny rule and nested shells (owner decision 2026-12-25):** A deny rule for commands also judges the fixed text that a command gives to a nested shell with `-c` or in a here-document, or to `eval`. Ask and allow rules judge the command as it is written.
- **Retry on another route:** a retry after a contained shell is blocked enters source and admission checks again with the selected host plan.
- **Background command blocks (owner decision 2026-12-04):** on macOS and Linux a Bash call may start a command in the background. A background start takes the same walk as a foreground one, and its card says so. A contained block stays in its container. Reading output or stopping needs no approval. Later changes to routes, permissions and settings apply to the next command. Headless starts end after 30 minutes by default and two hours at most. Explicit host requests and one-use launch permits stay in the foreground. **Local ports (owner decision 2026-12-05):** a desktop-only switch, off by default, lets new isolated macOS commands open ports reachable from this device's network; direct connections from the command to local addresses stay refused. Conditions: [lifetimes and platforms](permission-policy-design.md#background-command-blocks).
- **Home trust input (owner decision 2026-12-12):** `agents.custom.md` is a protected filename outside the Ave home trust review and the boot confinement verdict. An external edit of `AGENTS.md` blocks its managed refresh until the person approves the review; approval covers only the reviewed content. Conditions: [detail](permission-policy-design.md#home-trust-input).
- **Enclosing repository (owner decisions 2026-12-12 and 2026-12-13):** for a contained shell in a project without its own repository, the default-on **Include enclosing repository** permits reads of the nearest verified enclosing worktree and writes in its Git metadata on supported Windows and macOS backends; worktree writes stay within the roots already admitted. Linux uses its existing behavior. Configuration, hooks, control paths and the discovery marker stay protected; a foreign-owned repository, one at or above a home root, or one whose worktree contains the Ave home gets no grant. A contained agent can then delete that repository's refs and objects; turning the setting off removes this exposure. Ave never creates a missing protected name. Conditions: [details](permission-policy-design.md#enclosing-and-linked-repositories).
- **Linked worktree git directories (rule `realhome-linked-gitdir`, owner decision 2026-12-06):** a Windows container PowerShell launch whose approved root is a linked worktree also gets read-only grants for exactly its gitdir and common dir, only when both sides name each other and no link or share lies on the way, never a drive root or home. Git writes there stay denied. Conditions: [details](permission-policy-design.md#enclosing-and-linked-repositories).
- **Creating a repository in isolation:** where the isolation cannot create one (Windows, PowerShell on any system, and a clone into the write folder itself on Linux), a contained git init or git clone is refused before launch and points to the host request; the host card names the repository it creates.
- **Human evidence re-adjudication (owner decision 2026-11-13, EA only):** an ordinary card may offer a separate, unselected human action to re-adjudicate the sole host-proven static `write path not declared` HIGH as MEDIUM and remember the exact input in the chosen scope. Missing host evidence, concrete danger, other HIGH reasons, forced floors, reviewer failures and plugin self-report cannot use it. Admission, deny and ask rules and effect permissions keep their order. The raw verdict is unchanged; reuse enters at `R` and never matches as an ordinary allow. The [EA design](../design/evidence-readjudication-333.md) owns the contract.

### Extensions and MCP

- **Installing is the consent for background effects (owner decision 2026-12-24):** "3번으로 가고 설치하는 행위가 동의하는 행위로 되게 처리하면 될 듯. 설치 페이지에 보여주도록 하고. 그래도 될까?" An extension's own storage needs no approval and is denied outside it. Every other background effect is allowed only within the [declared background effects](architecture.md#extension-runtime) the person approved, by installing after the page showed them or later in settings or inbox, bound to the install source. What was allowed for that source stays allowed; only what an update adds is open. Within that scope a deny or floor still denies, and the card answers only ordinary asks. Any other ask, and any effect outside the scope, is denied. Inside a tool call of the model an effect asks for itself, with one exception (owner decision 2026-12-25): "익스텐션이 선언하고 사용자가 허용한 알림은, 모델이 부른 도구 안에서 보내도 묻지 않는다." A deny rule, an ask rule and a forced floor still decide before it. A redirect the server itself issued to an approved destination, without a body or host credential and with only the listed headers, skips the public-URL exfiltration screens (owner decisions 2026-12-21, "서버가 준 재이동 주소만 예외" and "두 가지 다 넓히기"), under [narrow conditions](permission-policy-design.md#extension-background-effects).
- **An extension page and its own tools (owner decision 2026-12-24, 자기 도구는 묻지 않기):** 설치한 확장의 화면이 그 확장 자신의 도구를 부를 때는 묻지 않는다. 확장이 되돌릴 수 없다고 적은 도구, 다른 확장이나 Ave의 도구, 모델이 부르는 호출은 지금처럼 다룬다. Owner decision 2026-12-25: "확장 화면이 대화에 글을 넣거나 Ave나 다른 확장의 도구를 부를 때는 지금처럼 확인한다."
  - Own: the host binds the page to an extension id and an admitted generation, and the tool to the same. A name the page gives never counts. The place of the page and a remote connection make no difference. Ave cannot tell a press from the page's own script, so both pass.
  - Irreversible: only a written `annotations.destructiveHint: true`. It changes nothing for the model's calls.
  - Order: at `K`, after admission, floors, deny and ask rules, the exfiltration guardrail and secret reads. A folder outside the allowed ones still asks. A folder the person picked in the dialog Ave opened for that extension counts as allowed for its page until Ave quits; a path the page only names does not. Confinement keeps its own approval per folder.
  - What the tool then does passes exactly where the extension's approved background work passes; everything else asks, and starting a conversation always keeps its own question. The call may also change the extension's own settings, secrets excepted; for the model's calls and background work they stay a protected target.
  - An `operationPolicy` still refuses what it refuses; its one-time grant is issued to the page's own call without a card. Pages of MCP servers that are not installed extensions get none of this. Results stay marked as extension content, and the audit names the page as origin.
- **Extension read declarations (owner decision 2026-11-06):** `annotations.readOnlyHint: true` takes the `K → readOnly MCP → allow` edge, whoever calls. `readOnlyHint` and `destructiveHint` are the only authorable annotations, and both as `true` is refused. A missing or false hint, or an operation policy with a write kind or a higher minimum risk, keeps ordinary approval for calls that are not a page's own. Admission, floors, rules and remembered decisions keep their order. The declaration grants no effect: command and network evidence, path checks, containment for command reads, egress, secret leases and host effects keep their own gates.
- **Extension dependencies (owner decision 2026-12-21):** installing, repairing, updating or removing them is host install work, not an extension effect. Extension code never triggers it, and no run-time grant can write a dependency root. The host fetches only the declared pinned artifacts through the marketplace network gate, runs no extension code while doing so, and may do so without a window. A hash mismatch is always refused. A changed download host waits for the user's review.
- **Extension starts (owner decisions 2026-11-25; macOS and Linux 2026-11-27):** with no confinement backend and optional isolation, each start is 질문†, also when the backend's readiness deadline expired. Several pending starts may share one card, each with its own yes or no. Consent is spent at spawn and never reused. Headless denies with one notice. A start beneath a holder or ancestor already admitted under a container backend is refused instead when its own deadline expires. No start is offered while the privacy helper is unavailable. On Windows, before the consent card of any extension start and again immediately before creating the process, the host rechecks the runtime root's boot identity, ownership and ACL and the pinned launcher's identity and digest; a failure refuses creation, attended and headless. Conditions: [integrity check](../design/windows-extension-policy-contract.md#details-of-the-decision-tree).
- **Windows trusted host extension starts (owner decision 2026-12-03):** an independent plugin entry child, local stdio MCP server or plugin command hook, blocked solely by the typed MXC staging or protected-name limitation or by a platform incompatibility that a completed probe proved, may start on the host after a present local desktop owner approves that launch or trusts its exact definition, once all other admission checks pass. Owner decision 2026-12-04 adds an executable outside the Ave install that MXC refuses with `image-path-unverified`, for one start, on an attended local desktop, after all other refusals were evaluated, with its path on the card. The approval binds the exact definition, is checked again at creation and is spent by one start; any change or a revocation needs a fresh decision. A confined ancestor, required isolation, a process-kind entry, a worker, remote origin, headless or unattended operation is ineligible. A missing or unhealthy helper, incomplete probe, timeout or unexplained error is no evidence. Rules, remembered approvals, modes and the reviewer supply no authority. The host process has the user's own permissions, and UI and audit call it unconfined. The recheck under "Extension starts" applies. Conditions: [contract](../design/windows-extension-policy-contract.md#details-of-the-decision-tree).
- **Per-server stdio MCP route (owner decision 2026-12-18).** After source, governance and deny checks, choose the route for the exact server definition. An unset override inherits extension confinement. Explicit on requires a proven holder: checking stays pending, unavailable refuses. Explicit off is a host start only with a current, exact local desktop owner choice and a present local desktop owner at each start. Required isolation, forced extension confinement, boot privacy interlocks and confined ancestry prevent this host route. The definition and owner authority are rechecked at process creation. An unevaluable definition or boundary denies under U3. Mode, tool approval, rules and reviewer do not answer the route choice.
- **Confined stdio MCP servers (owner decision 2026-12-18):** Conditions: [grants](permission-policy-design.md#mcp-and-approved-folder-grants).
  - Network: the server's own host-approved policy can add exact, public DNS names; explicit denies come first, and an added name is confirmed against its pinned public addresses. An off-list destination is denied; the worker never opens a shell, tool or background approval card. Only an attended owner settings review or an authenticated exact managed policy supplies standing scope. Headless can use it; a schedule cannot use it as its envelope. Withdrawal ends the traffic and retires the holder.
  - Write folder: an attended owner settings review or exact managed policy authorizes one existing canonical local directory for one server definition, with no parent or sibling. Protected names and explicit denies apply; an unknown boundary or a grant the backend cannot enforce is refused. An admitted cwd only selects a location. Revocation retires every holder carrying the grant; no start inherits it.
  - HOME: a persistent profile bound to that server and its admitted holder. User denies and other protected storage stay in force. A previous holder whose release cannot be proved bars profile reuse. A host launch gets none.
  - Data folder (owner decision 2026-12-25): "격리한 MCP 서버는 자기 데이터 폴더에 쓸 수 있다. 다른 서버의 데이터 폴더와 자기 프로그램이 있는 폴더에는 쓸 수 없다."
- **Location of an MCP program (owner decision 2026-12-22):** An MCP server that the owner configured and approved in Settings may run confined from any local path, as on macOS and Linux. The host checks the executable's identity immediately before launch and does not check its location or folder permissions. The protected install requirement stays for Ave's own images and for plugin images.
- **Installing an MCP server from the marketplace (owner decision 2026-12-25):** 조직 정책이 없거나 사용자 승인 서버를 허용하면, 마켓플레이스에서 MCP 서버를 설치하는 것이 그 서버를 쓰겠다는 승인이다. 조직 정책이 금지하면 지금처럼 거부한다.
- **Approved-folder read grant (owner decision 2026-12-17, "승인한 폴더만 허용 (권장)"):** an explicit, persistent approval of one canonical directory, on a host-owned card that names the extension and its worker, lets that confined extension and its delegated worker read it. It binds the install identity and the exact directory identity, and is refused unless the directory is on a local fixed volume, has no reparse point on its path, is not a volume root and does not pierce the sensitive floor. It never extends to parents, siblings or writes, and answers no other approval. Revocation retires every holder that carries it. Folders registered earlier get no grant until the user confirms them once. Conditions: [grants](permission-policy-design.md#mcp-and-approved-folder-grants).
- **Windows programs that run confined (owner decisions 2026-12-13, 2026-12-21 and 2026-12-22, "윈도우포함해서 모든 os 업계기본수준으로 맞추자", "실행 직전 SHA-256 재검사: 유지"):** which native images, base Python and sealed extension dependencies a Windows holder may start, from where, and what is checked before launch. Conditions: [holder selection and dependency seals](../design/windows-extension-policy-contract.md#details-of-the-decision-tree).
- **Windows development builds (owner decision 2026-12-21):** how a build started by the development launcher runs its holders from a staged copy instead of a protected install, and the known limit of that. Conditions: [development builds](../design/windows-extension-policy-contract.md#details-of-the-decision-tree).
- **Windows background local features (owner decision 2026-11-25).** “On Windows without a container backend, background local inference and indexing run behind a per-feature settings switch, default ON” and “With the switch on, the feature runs unconfined. With it off, the feature stays off and shows one notice. No confirmation dialog. The settings text states that on this PC the feature runs without containment.” Local memory inference is host-owned code, so the extension-start ask does not apply to it; with a verified holder it runs contained and offline, with no backend unconfined behind its switch, on by default. The Windows switches apply only with definitive, current backend absence and a verified home and runtime root. Pending, inconclusive or withdrawn evidence refuses inference (`local-runtime-unavailable`) and keeps indexing inactive with its index preserved. Extension-provided indexing follows the extension start ask.
- **Document engine (owner decision 2026-11-28):** “검증된서드파티라 안막을까하는데, 예를들면 사용자가 리브레오피스를 다른 앱처럼 설치하도록하고 우리는 이거 받아야 동작시킬수있다. 하는수준. 크롬을설치하는것처럼하고, 크롬을우리가따로 격리하지않잖아? 그런느낌” For Linux: “조건부로 켬”, “크롬을 설치하는 것처럼”. Ave starts the installed app unconfined, with no floor, start ask or holder, after it admits the app (publisher signature on macOS, root-owned path on Linux), and gives it only private copies of admitted documents. Linux starts it only while this boot's checks confirm the AF_UNIX filter for every confinement route in use; Windows is unsupported. Conditions: [checks](document-observation-engine.md#linux-condition).

### Browser, network and app control

- **Agent browser sites (owner decision 2026-11-08):** builtin tool use in agent-opened tabs is allowed. Opening a new HTTP(S) origin asks the human: this exact scheme, host and port for this session, any site for this session, or deny; dismissal denies. Grants are memory-only and never inherited by children. Top-level requests, including submits, redirects and new windows, pass site consent before loading; non-web schemes and embedded credentials are denied; admission, deny rules, explicit asks, the human-only exfiltration check and the sensitive-input and irreversible-submit guards stay. Headless denies.
  - One grant covers opening and fetching (owner decision 2026-12-11, "fetch 는 두개를 묶도록하자. 그게맞겠다"): a this-site grant answers `web_fetch` to that exact origin in the same conversation, and a `web_fetch` conversation allow lets the browser open it. Any-site stays browser-only, allow-once grants nothing, and revoking ends both. Such a fetch gets browser-level checks ("브라우저 수준"): the egress and exfiltration screens run before the grant and the reviewer is not asked. Deny and ask rules, 질문† and the private-network and cross-origin redirect checks of `web_fetch` still apply. A headless fetch never uses the grant.
  - `browser_eval` and `browser_fetch` (owner decision 2026-12-17) run in every attended mode only under an exact-origin this-site grant, never any-site. `browser_eval` runs only in non-popup tabs, and an exfiltration or secret hit asks the human; page JavaScript can reach any network and non-HttpOnly storage and act on the page without the submit guard, a disclosed limit. `browser_fetch` is `GET`/`HEAD` only, stays on the origin at every redirect, passes the egress and private-network checks and never shows credential headers. Headless and unattended runs always deny both.
  - Code mode (owner decisions 2026-12-17 and 2026-12-20): Per-action browser operations are not model tools. They are host API calls made from `browser_execute`, and each is classified and approved exactly as before. `browser_execute` itself is a read that grants no authority of its own; deny and ask rules and hooks still apply to it. It runs in a separate child process. It and `browser_search`, a local catalog lookup, deny when nobody can approve. On hosts without the offline holder it runs unconfined in that process, and the result, transcript and log disclose it. Conditions: [mechanics](permission-policy-design.md#agent-browser-and-code-mode).
- **External app-control requests (owner decision 2026-12-10, "원격 사용자도 응답 가능"):** a request from the local API, the CLI or an MCP client names a command of `src/contract/app-commands.ts` and enters at `XS`. An unknown or app-only command is denied. Reads and the listed reversible writes run without a card; the chat model only while a separate reviewer model is selected and stays unchanged, otherwise it is denied. The permission-mode change keeps its own card (`XM`). A sent message starts an ordinary turn, decided from `S`. A listed risky change (archive, delete, remove, extension off or uninstall) asks 질문† for this time only, answered here or from any current paired owner page; no mode, rule, reviewer, remembered approval or plugin answers it, and no approval surface, no answer, timeout or a disconnected caller means deny. The target is checked again at `XLIVE`; a changed or missing one is denied. The caller's claimed name is display text, never evidence. Conditions: [app control](permission-policy-design.md#app-control-requests).
- **Artifact link sharing (owner decision 2026-12-24):** 아티팩트 링크 공유: 사용자가 직접 누른 때에만 그 아티팩트 하나를 ngrok 링크로, 프라이빗은 임시 번호를 아는 사람만, 퍼블릭은 링크를 가진 누구나 볼 수 있게 열고, 사용자가 중지하거나 정한 시간이 지나거나 Ave가 끝나면 닫는다. 짝지은 내 컴퓨터의 원격 연결에서 직접 누른 것도 포함한다. 그 밖의 LAN·Funnel·공개 링크는 계속 거부한다.

### Remote people and computers

- **Own account only (owner decision 2026-11-02, 본인 계정만 연결 허용):** only the owner's account may pair, share or enter a bound turn. A missing or unverifiable identity suspends access and denies the action; a confirmed different owner revokes the binding for good. Messaging connections need the owner's own user ID registered at this desktop first; a code alone grants nothing, and changing the ID revokes earlier pairings and approvals. Before every remote effect and answer, identity, binding and session are checked fresh; an earlier result is never reused. Conditions: [checks and streams](multisurface-conversation-runtime.md#details-of-the-decision-tree).
- **Remote user (owner decision 2026-11-02):** a verified owner bound to the session enters the same tree as the local user, with the same rules, grants, mode, reviewer and 질문†. Being remote never creates an other-principal floor; external content still does. Remote input cannot turn a staged, app-message or plugin envelope into the user's own words; attachments and marked pasted text keep file-content taint, and unmarked remote text counts as typed. Conditions: [remote intake](multisurface-conversation-runtime.md#remote-intake-and-work-decisions).
- **Delegated jobs (owner decision 2026-12-23):** 맡긴 일: 짝지은 본인 컴퓨터에서 사용자가 직접 써서 보낸 일은, 허용한 폴더에서 새 백그라운드 대화를 시작할 수 있다. 원격 사용자와 같은 순서를 따르되 허용 모드 대신 기본 모드로 돌고, 질문은 받는 컴퓨터에만 뜨며, 그곳에 사람이 없으면 거부한다. 짝을 끊으면 그 컴퓨터가 맡긴 일도 중단한다. Such a job follows "Tainted project read" and "Work after reading", also with nobody there. It cannot use the conversation allow, and outside its permitted folder it reaches nothing.
- **Worker connection (owner decision 2026-12-24):** 작업자 연결: 사용자가 이 컴퓨터에서 직접 허용한 내 다른 컴퓨터만 이 컴퓨터의 Ave에 일을 맡길 수 있다. ngrok으로는 사용자가 정한 시간 동안만 열고, 일회용 키로 연결한 컴퓨터가 종단 간 암호화해 보낸 요청만 받으며, 고른 폴더 밖이나 대화 화면, 승인 응답, 설정에는 닿지 않는다.
- **Own computer, remote connection (owner decision 2026-12-24):** 내 컴퓨터 원격 연결: 같은 Tailscale 계정이고 양쪽 화면에서 여섯 자리를 확인해 짝지은 본인 컴퓨터는, 끊거나 30일 동안 쓰지 않을 때까지 이 컴퓨터의 모든 프로젝트와 대화를 열고 새 대화를 시작할 수 있다. 연 대화마다 원격 사용자로 묶이며 순서는 그대로다.
- **Cards of a conversation opened from a paired computer (owner decision 2026-12-24):** 원격 연결로 연 대화의 승인 카드는 그 대화를 연 컴퓨터에 뜨고, 사람은 이 컴퓨터 앞에 있을 때와 똑같이 답한다. 호스트 셸, 에이전트의 터미널 명령, 로그인된 탭, 새 사이트도 포함한다. 격리 끄기, 권한 모드와 규칙 변경, 확장 설치, 짝짓기는 이 컴퓨터 앞에서만 한다.
- **Terminals typed into from a paired computer (owner decision 2026-12-24):** 짝지은 본인 컴퓨터에서 사람이 원격 연결의 터미널에 직접 입력한 명령은 이 컴퓨터 앞에서 입력한 것과 같이 승인 없이 실행된다. 원격 연결 화면은 사람만 조작하며, AI 에이전트는 그 화면을 읽거나 대신 조작하지 않는다.
- **Ending a remote connection (owner decision 2026-12-24):** 원격 연결을 끊으면 그 컴퓨터에서 연 터미널을 닫고 그 컴퓨터에서 시작한 대화 차례를 중단한다.

### Delegation, templates and schedules

Conditions of all entries here: [workflow plan](../design/workflow-templates/engine-plan.md#details-of-the-decision-tree).

- **Delegated work (owner decision 2026-11-02):** after the parent's creating action passes its checks, a child, resumed child or routine fire runs as an independent session. It does not inherit the remote controller's authority or a shared browser/terminal choice, and its own tool calls pass this tree. Revoking the controller stops later admissions, answers and effect checks, not the delegated session. Ordinary parent/child cancellation, routine signals, headless policy and other-principal floors remain effective. A tab's input belongs only to the session that owns it; the parent may view children's tabs and activity (owner decision 2026-11-08).
- **Work approvals (owner decisions 2026-11-04 and 2026-11-16):** a plan approval, human stage gate, join-conflict gate, template confirmation, `Create and run`, schedule attachment or requested-output approval is the user's decision on a host work object, outside this tree like typed terminal commands. Locally each needs an explicit desktop gesture; a plan approval and a schedule attachment need the keyboard. Each binds the exact hash of what was shown, and a mismatch refuses. It only permits creating the children or starting the next stage; every tool call of a child still enters `CHILD → H`.
- **Remote work approvals (owner decision 2026-11-16):** every work approval can also be decided remotely, only over the owner's [Tailnet surface](multisurface-conversation-runtime.md#tailnet-only-remote-sharing-model-and-controller-follow-up) from a paired session bound to a current owner match, with the controller role and its work-decision capability, bound to the same hash and audited. For work approvals LAN, Funnel, public links and any other way in are refused. Without the Tailnet they stay local. Conditions: [work decisions](multisurface-conversation-runtime.md#remote-intake-and-work-decisions).
- **Template runs (owner decision 2026-11-16):** a confirmed version plus `Create and run` creates the stage children of exactly that `(templateId, version, graphHash)`, with no per-run plan approval. Only the current confirmed version starts; a mismatch or an archived version refuses. It grants no tool permission.
- **Stage sub-agents (owner decision 2026-11-16):** a stage may opt in to sub-agents, one level deep. They use the stage's approval surface, their cards name both, their tool calls pass this tree, they cannot spawn further and end with the stage. The surface is card delivery only: the shared browser/terminal choice, site grants and the no-confinement session grant are not inherited.
- **Allow for this run (owner decision 2026-11-16):** one more remembered scope at `R`, shared by the stage sessions of one run and their sub-agents. It ends with the run, is never saved, never answers a card that is already open and never covers a floor that cannot be remembered.
- **Schedules (owner decision 2026-11-16):** a schedule starts a template only through its own work approval for an exact version and hash; `routine_schedule` cannot create it, and confirming a new version does not move it. Human gates wait in Needs review without a timeout. A model-judged pass condition is a scheduler rule; it never answers, skips or pre-fills a card.
- **Unattended lane (owner decision 2026-11-16):** "예약 실행 단계는 묻지 않는다. 확정된 범위 안에서만 움직이고, 명령은 지금 모드를, 파일 수정은 저장된 프로젝트 승인을 따른다. 허용 모드에서는 파일 수정에 저장된 승인이 필요 없다. 그 밖의 허용 규칙과 승인은 쓰지 않는다. 거부 규칙은 그대로 적용하고, 물어야 하는 것은 거부한다." (owner decision 2026-12-25) The lane depends on how the run started, not on whether someone is reachable. Admission, deny rules, hooks and every floor come first; then `UN → EV → KU`. A 질문† target, a matching ask rule, an exfiltration signal, a user-owned surface, a host shell and anything outside the envelope deny with "do not retry"; nothing is queued. Local reads stay in the stage workspace and the declared read roots. Targets are resolved at the decision (owner decision 2026-11-28, "판정 시 해석 + 경쟁은 한계"). Sub-agents inherit the envelope and cannot widen it. Only a template whose stages are all read-only runs without the isolation proof (owner decision 2026-11-27); that route allows only fixed-category local readers and has no egress. Every unattended stage, including the proof-free route, may also call the host's run-failure report tool, which the host adds to each envelope at confirmation; its only effect is to end its own stage as a reported failure with the model's reason (owner decision 2026-12-10, "트리에 한 줄 예외").
- **Envelope (owner decision 2026-11-16):** it only narrows. It may declare network domains and MCP or extension tools whose effect is local generation or fetching, each confirmed explicitly with a flag that says whether data leaves the machine; both are empty unless the owner fills them in. The flag permits nothing. It can never hold an outward-publishing tool, host shell, 질문† target, secret file, user-owned surface, or a local or private-network destination. Whatever it says, unattended runs change no settings, rules, permissions, extensions, MCP servers, templates, schedules or routines, do no sign-in, open no new browser origin, and never touch the keychain, credential stores, escalation or an unsandboxed retry.
- **Unattended reviewer (owner decision 2026-11-16):** inside the envelope it checks unproven or destructive sandboxed commands and declared tools and can only deny: low or medium continues, high, an error or an open breaker denies. No model choice, resubmission or card.
- **Requested outputs (owner decision 2026-11-16):** nothing leaves an unattended run. Publish, upload, post, send, push, merge and purchase become outputs that the host executes, through the ordinary tree, only after a human approved that exact output and with the approver present.
- **Stage workspaces (owner decision 2026-11-16):** each stage works in its own folder under `~/.ave/worktrees/`, which is its project root and, for that session and its sub-agents only, no protected path; the host binds the session to the real path, so links and `..` cannot widen it. Everything else in `~/.ave` stays protected. Ignored files are copied or linked only by the user's patterns, and only if the run's own `.gitignore` files ignore them too (owner card 2026-12-08). Setup commands are ordinary tool calls and need the envelope in the unattended lane.

## Definitions

### 질문† and protected paths

- 질문† (ask-human) triggers: protected paths, critical delete, project escape, other-principal turn, the no-confinement floor, and the shell analysis-limit floor.
- **Protected paths** (owner decision 2026-11-25), files the host runs later outside confinement: .git .vscode .idea .husky .cargo .devcontainer .yarn .mvn .config/git .bashrc .zshrc .zprofile .profile .envrc .gitconfig .npmrc .mcp.json; of agent folders only .agents and Ave's own config/home dirs, not other agents' folders such as .claude or .codex. Exceptions: a stage's own workspace, and an extension's own settings changed by its own page (secrets denied). Copy commands: [operands](permission-policy-design.md#native-copy-operands).
- **Protected names (owner decisions 2026-11-24 and 2026-11-27):** a protected name is never created or written by a confined child, and Ave never creates it for the user to keep. For Git this means the repository of each write root: its `.git`, the metadata and common directories that resolves to, its submodule stores, and its submodule checkouts' `.git` files. On Linux and Windows a repository nested deeper in a write root is ordinary project content; on macOS name patterns also cover nested `.git` folders. (owner decision 2026-12-22) On Linux, while a command or a hook runs, and while an extension that writes only Ave's own folders runs, Ave holds an absent protected name with an empty placeholder, creates any missing folders above it and keeps them from being moved, and removes what it created when the last one using it ends, or at the next launch or restart if Ave stopped first. A long-running Linux extension that may write a folder of the user's gets no placeholder in that folder: an absent protected name there is watched. Where a platform cannot deny a name that is absent at launch (for example `.vscode`, `.idea`, `.git/hooks`), or does not hold it with a placeholder, the name is watched: one that appears is moved to quarantine under the Ave home, the command result carries a named violation, and the user is told and may restore it. A failed move refuses host-side consumers of that workspace. When the check runs, and how each platform holds an absent name, are in [architecture.md](architecture.md#ave-home-boundary-and-protected-name-mechanics). Conditions of the Windows write floor, of an absent `config.worktree` (owner decision 2026-12-23) and of ACL write grants: [Windows](../design/windows-extension-policy-contract.md#details-of-the-decision-tree).
- **Ave home (owner decision 2026-11-07):** a confined process cannot read the Ave home, including children added later, except the children listed in `src/permissions/ave-home-read-boundary.ts` and its own grants: workspace, sandbox HOME and temp, its own extension or server directories, and the host runtime layout. A directory an extension chooses there is refused. `certs` and `sessions` need their own grant. A home or entry that cannot be resolved safely refuses confinement. On Windows no write grant may equal, hold or sit inside a confinement backend's own state, except the container's own staging root and sandbox HOME. The host's credential stores (encryption keys, credential DBs, cookie/token stores) stay admission-denied. Conditions: [boundary and backend state](permission-policy-design.md#denies-and-runtime-roots), [Windows grants](../design/windows-extension-policy-contract.md#details-of-the-decision-tree).
- **The user's own deny beats a host pierce (owner decision 2026-11-26):** a grant the host needs for a confined launch re-opens only host floor rows. A user's read deny that covers a path the host needs, or may cover it, fails the launch and names the rule; one inside that path stays in force and is told once. For the saved-session read of the macOS and Linux shell it withholds what it matches instead. A user-configured read boundary is an explicit rule, evaluated before modes. Conditions: [denies](permission-policy-design.md#denies-and-runtime-roots).
- **A Windows deny that cannot be enforced** is never dropped: boot refuses confinement and host shells take the no-confinement floor; a deny of one command fails that command, which never runs unsandboxed. Conditions: [denies](permission-policy-design.md#denies-and-runtime-roots).
- **Share and device spellings:** a path is judged by the place it reaches, without network contact. A loopback or device spelling of a local drive carries the drive path's evidence and also counts as an unknown protected target, so an ordinary read asks and headless denies. The one exception: a PowerShell read through a drive alias such as `\\?\X:`, in a stage that can only read, gets the drive path's decision. A spelling that names no local drive takes the one-shot project-escape floor in every mode, unless it lies in an authorized share workspace; no rule or grant passes it. A folder grant in one spelling never admits the other. Writes through such spellings are refused by the file tools and take the floor in PowerShell. A share is an upload signal as a destination. Conditions: [forms](permission-policy-design.md#device-and-share-spellings).
- **Checkpoint available:** decided on the real path of each write target. A leaf link cannot be restored, so it asks; a folder link inside the project is followed; one that leaves the project is an escape. Conditions: [detail](permission-policy-design.md#restorable-writes).

### Floors that offer more than once

A 질문† card is for this time only, except: the no-confinement floor when it is the only one; a file edit outside the folder when the turn's own file reads are the only reason; and an existing conversation allow, which holds after outside content. The trust receipt of Windows trusted host starts is separate.

### No-confinement floor

Reason code `sandbox-unavailable`; owner decisions 2026-11-08, 2026-11-24 and 2026-11-25. Confinement was requested and cannot be proven for this start (shell, hook, extension start, terminal). The causes:

- the sandbox is on and no backend is usable;
- a backend is active but does not contain shells;
- Ave home privacy is unverified at boot, for any reason: host shells then take the floor on every route.

A start check that is still running is not a cause: the command waits, bounded, then is refused with a retry notice. The rules:

- Grants, prefix or tool rules, modes, the reviewer and the surface choice do not answer this floor. While boot privacy is unverified nothing saved answers it, and the card cannot save anything durable.
- The card for shells, hooks and agent terminal commands offers this session when this is the only floor. That answer covers every later shell command and host hook of the session, in memory only, until the conversation ends or Ave restarts; the ordinary stages then decide without a reviewer, and what is not allowed by a rule or 허용 keeps this card. It never satisfies an ordinary ask. With another 질문† the card is once-only. A headless blocking hook is denied and can refuse its turn.
- Saved rule: with verified boot privacy and no other reason to ask, an attended command runs on a saved host rule that matches it exactly. In a bound terminal the session choice then still decides; without such a rule Auto keeps this card.
- Windows Git Bash, when the container cannot start it, with verified Ave home privacy at boot and no other reason to ask: the card offers once, the exact command, an eligible token prefix, or this command for this conversation (owner decisions 2026-12-03, “승인 후 실행” and “정확+접두사”), and waives nothing else. A literal `pwd` or `echo` and a verified git read run without a card. With nobody there a saved project rule may run it, with the same checks of policy, physical folder and program identity (owner decision 2026-12-07); without one it denies and names the requirement. Deny rules come first and an ask rule still needs a person. A saved rule needs a program on an NTFS volume whose identity is verified; otherwise each run is approved once at this desktop.
- Headless and remote requests otherwise deny. The exception (owner decisions 2026-12-24, “이번 대화 동안 허용도 가능”): “다만 사용자가 원격 연결로 연 대화에서는 그 대화를 연 컴퓨터에 카드가 뜨고, 컴퓨터 앞에 있을 때와 같게 이번 명령 한 번 또는 이번 대화 동안 허용할 수 있다.” That allow ends with the conversation or the connection. A saved rule for running without isolation is made at this computer only.

Conditions: [rechecks and saved rules](permission-policy-design.md#no-confinement-floor-conditions).

### Reading and working after outside content

"Tainted project read" lifts only the other-principal floor on built-in reads whose every target, as typed and resolved, lies in an approved project root, whatever tainted the turn. "Work after reading" lifts it when the turn's own built-in file reads are its only other principal, for a restorable built-in write inside those folders and for a contained command whose folder and every named path lie there; the call then takes the decision it had before the read. The taint itself stays, so a later call these rules do not cover still takes the floor. Every other rule and floor keeps its order, and no deny or ask becomes an allow. In 허용, "Reading in Allow mode" goes first: content from file reads alone neither asks nor denies, also with nobody there; in a template stage only for its commands and file edits.

"Tainted project read" does not lift the floor for:

- a secret (checked first), a protected name or a `.ave` folder below the project, a credential store, a project escape, an Ave home path other than the default workspace, a share, device or drive-relative spelling;
- a turn that also has an approval-reason prefix, a staged source, agent-message taint or a remote controller other than the owner's remote connection or a job from the user's own computer;
- a headless read other than in such a job, or a read in the unattended lane.

"Work after reading", in the modes other than Allow, does not lift it, once only, for:

- a turn that also holds web, browser, extension, other-agent (except the report of a helper that read only files, see "Sub-agents of a conversation"), app, skill or saved-memory content, or resumes a turn that did or that ran any command; a command that contacted a host or ran without isolation counts as such content for the rest of the turn;
- a turn that starts with pasted text, an attachment or another staged source, or has an approval-reason prefix;
- a turn the user did not type or queue: a routine, a template stage, a sub-agent other than one that works for the conversation, a remote controller other than the owner's remote connection or a job from the user's own computer, a headless run;
- a target with a secret name, any other 질문† target, an exfiltration signal, a request to leave the sandbox;
- any read or write outside those folders, and a command with a path outside them or one its text does not show; a file write there can be answered for the conversation, and what the conversation already allowed is not outside;
- every host a covered command contacts, also one allowed earlier.

### Exfiltration signal

An upload signal in command text (owner decision 2026-10-30) is a guardrail, not 질문†: an ordinary ask in 기본, the reviewer in auto, allowed in 허용, denied headless before the reviewer in every mode. An applicable allow rule or remembered grant precedes it. On a user-owned surface it always asks the human on a normal card, whatever the session choice (owner decision 2026-10-31). In the unattended lane it denies before the envelope. The security boundary for network egress is the sandbox egress proxy (default-deny host allow-list), not this screening; a host shell in 허용 can run wrapped uploads, a disclosed limit.

### Shared surface choice

Actions in logged-in browser tabs and in the user's host terminal tab are their own surface (owner decisions 2026-10-30 and 2026-11-02). One choice per conversation covers both. It is in memory, not inherited by children and not kept across sessions:

- **이 세션 모두 허용 / Allow all this session**: later actions run without asking.
- **오토 / Auto**: the reviewer checks only logic: does the action follow from the request and the current step, on the intended tab, without extra steps? Fail or uncertain means a normal card.
- **모두 질문 / Ask every time**: the default, also when the card is dismissed.

Deny rules, admission, ask rules, exfiltration, credential entry and payment or irreversible-submit protections come first in every choice. Allow rules and remembered grants do not replace the choice. Headless denies. An agent command in the terminal runs on the host, so the no-confinement floor comes before the choice. What the user types there is the user's action and never gated.

### Reviewer, cards and answers

- **The reviewer said no (owner decision 2026-10-30):** on high the model accepts the denial; or resubmits once per request, quoting a user message in this session that explicitly permitted the action, which the host verifies and sends with its own facts; or asks the user with a normal card. A second high, or a missing or unverifiable quote, goes to the card; headless denies. 질문† and deny never reach this choice. The model's reasons are an untrusted claim, and the choice grants no authority. Only requests with a sealed resumable anchor get the choice; others go to the card. An error goes to the card. After 3 consecutive or 20 denials in a turn, the rest of the turn goes to the human. Each stage session and stage sub-agent has its own breaker (owner decision 2026-11-16). Conditions: [detail](permission-policy-design.md#reviewer-denial-and-model-choice).
- **An answer counts only for the question shown.** When it arrives, the owner of the card checks the call again; a changed question, a newer denial or a check without a result refuses it. What the card should remember is saved only after the answer stands, and an allow is spent once. Skill-load and hook cards bind the same session and remote authority (owner decision 2026-11-02). Host approvals bind the physical working folder; another folder asks again. Conditions: [mechanics](permission-policy-design.md#answers-and-working-folders).
- **Exact effect:** extension effects are evaluated one by one through this pipeline. An approval binds that effect; a tool-level reviewer allow never opens every effect. Headless effects follow the headless rule.
- **Extension page cards** go to the focused main window, with the extension named; with no main window, an action that needs a card is denied. A click in the page is no user gesture. Conditions: [delivery](permission-policy-design.md#extension-background-effects).
- **Hooks:** reviewed or managed PreToolUse and PermissionRequest hooks may replace input; a changed input restarts the whole decision, at most three times; an identical one changes nothing. A sealed resumption or host sign-in denies a replacement. A hook allow never grants permission. Hook context is capped and attributed.

### Network classes

A name that resolves to a loopback or private address is local. Shell egress sends public and local destinations through ordinary policy; a fresh ask for a local one can be remembered only in memory, and a grant must match destination and class. Reserved destinations (link-local, metadata, unspecified, multicast) are always denied. Host fetch needs an explicit grant for private addresses, even when the host is allow-listed, and loopback its own allow-listed literal. The unattended lane denies local and reserved destinations.

## Limits

- **A confined start can be refused before any tool call reaches this tree.** Each refusal names its cause and never substitutes another route. Conditions: [closed list](permission-policy-design.md#launch-admission).
- **Ave home:** where a platform cannot deny the Ave home as one directory, a top-level child created after a launch's enumeration is covered from the next launch, and the home's top-level files are held as file rows. A deny on a single file (home dotfiles such as `.gitconfig` and `.npmrc` among them) can bind to the file present at launch, so a long-lived confined child, including a background command block, can read a file the host replaces by rename-over, and on Linux may also write a write-protected file the host replaces that way; per-command shells re-apply their denies on every launch. The per-platform detail is in [architecture.md](architecture.md#ave-home-boundary-and-protected-name-mechanics). On macOS, the contained shell’s generated profile opens reading folder by folder, so the carved folders on the way to the Ave home cannot be listed and a name added there during a command becomes eligible for reading on the next command; 이미 실행 중인 macOS 확장은 다시 시작할 때까지 새로 생긴 이름을 읽지 못한다 (owner decision 2026-11-27).
- **Container runtime root:** the shell policy refuses a working directory inside it. Windows establishes the root at sandbox start-up. If the root cannot be proved private, every container start is refused. On Linux a root removed while Ave runs is not created again: every container start is refused, and the user is told to restart Ave (owner decision 2026-12-11, "거부 유지 + 재시작 안내"). Conditions: [runtime roots](permission-policy-design.md#denies-and-runtime-roots).
- **Same-user changes between check and use** are accepted: a process that can swap a link, drive, program or launcher already acts as the user. For extension starts on Windows see the owner decision of 2026-12-14 in the [contract](../design/windows-extension-policy-contract.md#details-of-the-decision-tree).
- **Windows:** container shells get no saved-session read. A contained PowerShell command that is too long for the system's command line is refused before its card and points to a script file in the project. Raw IP evidence: “proxy-mode evidence accepted” (owner decision 2026-11-28), under the [contract's](../design/windows-extension-policy-contract.md#details-of-the-decision-tree) conditions.
- **Not yet implemented:** one stable reason code for every launch refusal, and common wording for headless denials that tool results report.
- **Identity:** equal login names can exist in different tailnets, so login equality is no proof of one global account.
