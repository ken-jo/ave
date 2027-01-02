# Ave permission decision tree

Who is asked when. A change here needs an owner decision, names the sentence it replaces and moves that one to the [history](permission-decision-history.md). Conditions are in the [design notes](permission-policy-design.md#notes-for-the-decision-tree); they never change an answer. Korean sentences are the owner's words; the English adds only what they leave open.

## Words

1. **Runs** (실행): no question. **Refused** (거부): does not run; the model gets the reason and the turn goes on.
2. **Asks** (질문): a card, which a saved rule or an earlier answer can replace. **Reviewer** (검토): the automatic reviewer answers first. **Asks once** (한 번 질문): a person who is there answers, for this time; no rule, mode, reviewer or memory does, except where [Cards](#cards-and-answers) says so.
3. **Person there** (사람 있음): the owner can answer now, here or over their own remote connection. An owner who is away counts: the card waits. **Nobody there** (사람 없음): no card can be answered, as in a command-line run, or a schedule or job with nobody at the computer.
4. **Project** (프로젝트): the conversation's folder, its other project folders, and folders handed in with a run. A conversation without one uses its default work folder; a template stage uses its own workspace.
5. **Isolated** (격리): a command held by a container that was proven for this start. **Host shell**: a command that is not.
6. **Protected file** (보호 파일): a name on the [list](#files-and-folders) that this computer runs or obeys later. **Secret file** (비밀 파일): credentials and keys, such as `.env`.
7. **Outside content** (바깥 내용): text in the turn from the web, an extension or MCP server, an app, a skill or saved memory. Alone it changes no answer: it counts from the moment the turn has also read a file with Ave's own reading tools. An attachment, marked pasted text and another agent's message count at once. ‡ marks where a file read alone counts.
8. **New connection** (새 접속): to an address that no rule, earlier answer, message of the person or saved task of a schedule allows.
9. **Restorable** (되돌릴 수 있음): Ave holds a checkpoint of the real file.
10. **Modes**: **Default** (기본), **Auto** (오토), **Allow** (허용). A new installation starts in Default.

## The tree

```mermaid
flowchart TD
  S["도구 호출"] --> H{"출처와 본인 확인 · 훅 · 거부 규칙 · 드라이브 루트 삭제 · sudo 같은 금지된 형식 · 판단 가능?"}
  H -->|"막힘 또는 판단 불가"| DENY["거부"]
  H -->|"훅이 입력을 바꿈: 처음부터, 최대 3회"| S
  H -->|통과| L{"예약이 시작한 템플릿 단계?"}
  L -->|예| EV{"확정된 범위 안?"}
  EV -->|"밖 · 질문이 필요한 일 · 호스트 셸"| DENY
  EV -->|"작업공간 읽기 · 범위의 도메인 · 실패 보고"| RUN["실행"]
  EV -->|"격리된 명령 · 파일 수정"| NB
  EV -->|"범위에 적은 도구"| RU{"검토: 좁히기만"}
  RU -->|"낮음 · 중간"| RUN
  RU -->|"높음 · 오류"| DENY
  L -->|아니오| O{"한 번 질문할 일? 보호 파일 · 위험한 삭제 · 패턴으로 지우기와 옮기기 · 밖으로 나가는 링크 · 바깥 내용과 파일을 함께 읽은 뒤의 표시된 일 (‡는 파일만 읽어도) · 읽어 낼 수 없이 긴 명령 · 격리 증명 실패"}
  O -->|"예, 예외 없음"| P1{"사람 있음?"}
  P1 -->|예| ONCE["한 번 질문"]
  P1 -->|아니오| DENY
  O -->|"아니오, 또는 예외: 이번 대화에서 허용함 · 허용 모드의 평범한 git · 격리 없는 실행의 저장된 규칙"| U{"로그인된 탭이나 사용자의 터미널?"}
  U -->|예| UP{"사람 있음?"}
  UP -->|아니오| DENY
  UP -->|예| UC{"이 대화의 선택"}
  UC -->|"모두 허용"| RUN
  UC -->|"모두 질문 (처음) · 묻는 규칙 · 올리기 신호"| ASK["질문"]
  UC -->|오토| UL{"요청에서 나온 일인가?"}
  UL -->|예| RUN
  UL -->|"아니오 · 모름"| ASK
  U -->|아니오| R{"묻는 규칙 · 허용 규칙 · 기억한 답"}
  R -->|"묻는 규칙"| P2{"사람 있음?"}
  R -->|"허용 규칙 · 기억한 답 (사람 있을 때) · 사용자가 메시지나 예약의 할 일에 적은 내 컴퓨터·집 안 네트워크 주소"| RUN
  R -->|없음| K{"무슨 일?"}
  K -->|"파일 읽기 · 설치한 스킬 · 읽기 전용 확장 도구 · 확장 화면의 자기 도구"| RUN
  K -->|"에이전트 탭의 새 사이트 · MCP 서버 스킬의 새 글"| P2
  K -->|"프로젝트 안의 되돌릴 수 있는 수정 · 격리된 프로젝트 작업 · 읽기만 하는 호스트 명령 · 에이전트 탭 조작"| W{"사람 있음?"}
  W -->|예| RUN
  W -->|아니오| NB
  K -->|"비밀 파일 읽기 · 되돌릴 수 없거나 프로젝트 밖인 수정 · 새 접속 · 그 밖의 확장 도구 · 그 밖의 명령"| M{"모드"}
  M -->|기본| P2
  M -->|오토| RV{"검토"}
  M -->|"허용 · 사람 있음"| RUN
  M -->|"허용 · 사람 없음"| NB{"표의 사람 없음 칸"}
  NB -->|실행| RUN
  NB -->|거부| DENY
  RV -->|"낮음 · 중간"| RUN
  RV -->|높음| MC{"모델의 선택"}
  MC -->|받아들임| DENY
  MC -->|"사용자의 허락을 인용, 한 번"| RV
  MC -->|"카드 요청"| P2
  RV -->|"오류 · 두 번째 높음 · 거부가 쌓임"| P2
  P2 -->|예| ASK
  P2 -->|아니오| DENY
  ASK -->|거절| DENY
  ONCE -->|거절| DENY
  ASK -->|승인| V{"실행 직전 다시 확인"}
  ONCE -->|승인| V
  V -->|같음| RUN
  V -->|"바뀜 · 철회됨"| DENY
  X["다른 프로그램의 앱 제어 요청"] --> XA{"명령 표"}
  XA -->|"없음 · 앱에서만"| DENY
  XA -->|"읽기 · 되돌릴 수 있는 변경"| RUN
  XA -->|"위험한 변경 · 권한 모드 변경"| P1
  XA -->|"메시지 보내기: 새 차례"| S
  E["격리 없이 확장이나 MCP 서버 시작"] --> EB{"격리가 필수? 설치할 때 알렸나?"}
  EB -->|필수| DENY
  EB -->|"마켓플레이스 MCP 서버, 설치 때 알림"| V
  EB -->|"그 밖"| EP{"사람이 이 컴퓨터나 짝지은 본인 기기에 있음?"}
  EP -->|아니오| DENY
  EP -->|"예, 이 정의를 이미 신뢰함"| V
  EP -->|"예, 그 밖"| ONCE
  classDef run fill:#d4f7d4,stroke:#2a2,color:#123
  classDef ask fill:#fff3c4,stroke:#c90,color:#321
  classDef rev fill:#dbe8ff,stroke:#36c,color:#123
  classDef deny fill:#ffd6d6,stroke:#c33,color:#311
  class RUN run
  class ASK,ONCE ask
  class RV,RU,UL,MC rev
  class DENY deny
```

## Who asks when

Deny rules come first, everywhere. "Nobody there" lists only the modes in which something runs; every other mode is refused, and so is a high risk from the reviewer. ‡: in Default and Auto the cell holds after a file read alone.

| Action | Default | Auto | Allow | Outside content and a file | Nobody there |
|---|---|---|---|---|---|
| Read a file in the project, also by a [schedule](#templates-and-schedules) | runs | runs | runs | runs | runs |
| Read a protected file | runs | runs | runs | asks once ‡ | runs |
| Read a file outside the project, with a file tool or a command that only reads | runs | runs | runs | asks once ‡ | runs |
| Read a secret file | asks | reviewer | runs | asks once ‡ | refused |
| Load an installed skill | runs | runs | runs | runs | runs |
| Load an MCP server's skill, new or changed text | asks once | asks once | asks once | asks once | refused |
| Change a project file, restorable | runs | runs | runs | asks once; Allow, or with nobody there a schedule with its switch on: runs | Allow, or a schedule with its switch on: runs; otherwise only with a saved project approval |
| Change a project file, not restorable | asks | reviewer | runs | asks once ‡ | Allow: runs; otherwise only with a saved project approval |
| Change a secret file in the project with a file tool, restorable (a command keeps no original: next rows) | runs | runs | runs | asks once ‡ | refused |
| Change a file outside the project | asks | reviewer | runs | asks once ‡ | refused |
| Change a protected file, a dangerous deletion, a link that leads out | asks once | asks once | asks once | asks once | refused |
| Delete or move by a pattern (`rm *.txt`) | asks once | asks once | asks once | asks once | refused |
| Delete a drive root | refused | refused | refused | refused | refused |
| `sudo`, `su`, `doas`, `eval`, or code from the network piped into a shell | refused | refused | refused | refused | refused |
| Isolated project work: reading, editing, builds, tests, scripts | runs | runs | runs | runs | Default: read-only commands; Auto and Allow: also other commands Ave knows; command-line Allow runs and jobs from the owner's computer: runs; a schedule with its switch on: [builds, tests and scripts run](#templates-and-schedules) |
| Isolated command of any other kind | asks | reviewer | runs | asks once | refused; one plain command that gets an address: Auto: reviewer; Allow: runs; command-line runs: [see there](#nobody-there) |
| The same with a secret file, a path outside the project (unless it only reads there), or a path Ave cannot make out | asks | reviewer | runs | asks once ‡ | refused |
| New connection of an isolated command | asks | reviewer | runs | asks once ‡ | Auto: reviewer; Allow: runs; command-line Allow runs: refused |
| Everyday Git work, a new repository | asks once | asks once | runs | asks once | Allow: runs |
| Git that deletes or overwrites history, or changes hooks or other settings | asks once | asks once | asks once | asks once | refused |
| Git Bash on Windows, any command, `git commit` too (exceptions in [Isolation](#isolation)) | asks once | asks once | asks once | asks once | only with a saved rule |
| Host shell, proven to only read | runs | runs | runs | asks once ‡ | only with a saved rule |
| Host shell, anything else | asks | reviewer | runs | asks once ‡ | only with a saved rule |
| Command too long or complex to judge | asks once | asks once | asks once | asks once | refused |
| Isolation wanted but not proven | asks once | asks once | asks once | asks once | refused, except the Git Bash rule in [Isolation](#isolation) |
| Fetch a web page | asks | reviewer | runs | asks once ‡ | Auto: reviewer; Allow: runs |
| Web address of this computer that the person wrote | runs | runs | runs | runs | runs |
| Agent's own browser tab: work in it | runs | runs | runs | runs | refused |
| Agent's own browser tab: open a new site | asks | asks | asks | asks | refused |
| Tab the person is logged in to, the person's terminal | conversation's choice, first: asks | same choice | same choice | asks once | refused |
| Extension or MCP tool declared read-only | runs | runs | runs | asks once ‡ | runs |
| Extension's own tool, called by its own page | runs | runs | runs | runs | runs |
| Any other extension or MCP tool | asks | reviewer | runs | asks once ‡ | Auto: reviewer; Allow: runs |
| Start a hook the person reviewed or approved when installing it, unchanged, in isolation ([Hooks](#cards-and-answers)) | runs | runs | runs | runs | runs |
| Start an extension or MCP server without isolation | asks once | asks once | asks once | asks once | refused |
| The same for an MCP server from the marketplace whose installation said so | runs | runs | runs | runs | runs |
| Command text that looks like an upload | asks | reviewer | runs | asks once ‡ | isolated, one plain command that sends ordinary project files: Auto: reviewer; Allow: runs; command-line runs: [see there](#nobody-there); otherwise refused |
| Whatever an ask rule names | asks | asks | asks | asks once | refused |
| What the person allowed for this conversation | runs | runs | runs | runs | does not count |
| Another program changes the app: reversible | runs | runs | runs | runs | runs |
| Another program changes the app: risky, or the permission mode | asks once | asks once | asks once | asks once | refused |

Template stages that a schedule started have [their own rules](#templates-and-schedules).

## Rules

### Files and folders

- **Work folder** (2026-12-11): "코덱스에 맞춤. 작업폴더로 이미 설정되었으니 추가권한문의 없이 수행할 것". This holds for a turn the person sent, a schedule [in an open chat](#templates-and-schedules), and their helpers.
- **Default work folder** (2026-12-25): "프로젝트 없는 대화의 기본 작업 폴더는 그 대화의 프로젝트 폴더로 본다."
- **Ask once** (2026-12-25): "보호 파일, 위험한 삭제, 프로젝트 밖으로 나가는 링크는 매번 한 번만 허용한다. 다른 주체의 내용이 섞인 차례도 한 번만 허용하지만, 이번 대화 동안 이미 허용한 것과 파일만 읽은 뒤의 폴더 밖 수정은 예외다."
- **Protected files**: `.git .vscode .idea .husky .cargo .devcontainer .yarn .mvn .config/git .bashrc .zshrc .zprofile .profile .envrc .gitconfig .npmrc .mcp.json .agents`, and Ave's own folder. An isolated command never creates one, apart from Git's own work in the project's repository.
- **Ave's own folder**: an isolated program cannot read it, except the work folders and what the program itself was given. Ave's credential stores are refused to every tool.
- **Drive root** (2027-01-01): "드라이브루트삭제는 하네스수준에서 막읍시다", "c뿐만아니라 모든드라이브루트는 삭제를 막음". Also shares, mounted volumes, and everything directly in a root (`D:\*`). A folder below is ordinary. The root of another computer (`ssh h 'rm -rf /'`) counts too; nothing else that `ssh` runs there is a fact about this computer.
- **File patterns** (2026-12-25): `ls *.txt`처럼 폴더가 분명한 파일 패턴은 그 폴더의 파일로 본다. 읽기는 모드의 평소 답을 따르고, 지금 묻는 삭제·이동·덮어쓰기는 계속 묻는다. 보호된 이름과 맞을 수 있으면 그 이름처럼 다룬다. A pattern in the folder part (`cat fak*/x`) is an unknown path.
- **`find` with a condition** (2027-01-02, yes to "조건을 붙여 지우는 find … -delete도 rm처럼 판단할까요?"): at the project folder, `find . -name '*.pyc' -delete` is answered like `rm` of those files. The condition counts only if it is a name or path pattern that cannot match a protected file, for every deletion in the command. Without one, or with only an age, a size or a type, the command empties the folder and asks once. Below the project folder `find` follows the mode, unless its pattern names a protected file. A protected file that only a pattern could match counts while it is there. Whatever command gets the found files (`-exec`, `| xargs`) asks once if it would delete or change a protected one among them.
- **Same place, same answer**: a path is judged by the place it reaches. A spelling that names no local drive asks once.
- **A saved project approval** covers exactly the files it names. With nobody there, instruction files such as `AGENTS.md` are never changed.
- **Reading by command**: a command that only reads (`cat`, `Get-Content`, and going through subfolders with `find`, `ls -R`, `grep -r`, `Get-ChildItem -Recurse` or `findstr /s`) gets the answer of `read_file` for the same place, apart from secret files, which the table names. On the host shell with nobody there it still needs its saved rule. An isolated one keeps that answer after outside content and a file were read, and with nobody there: a folder search, `git grep`, `git log`, `git diff`, `jq` and the like run where every program in the line only reads, every place stays in the project, no secret file is named, and nothing in it can start another program, write or connect.
- **Device paths on Windows**: reading a local drive through a spelling such as `\\.\C:` or `\\localhost\C$` asks once, and the file tools refuse to write through one.
- **Changing a secret file** by command asks as the table says for isolated commands and the host shell, also inside the project: a command keeps no original. Only the file tools do.
- **Closed by the person** (2027-01-01, "만들기"; 2027-01-02, "그 파일만 막고 시작"): a saved `Read(<path>)` or `Edit(<path>)` deny closes a file or folder, for reading or for changing, for every file tool and every isolated command, in every mode, and beats anything Ave would open for a program. Searches and listings pass it over and say how many. Extensions and MCP servers start with it closed; one fails to start, naming the rule, only when the rule closes its program or its whole folder. A command without isolation is refused when it names the file, but what its programs open is not held, nor are versions stored in Git. A rule the isolation cannot hold refuses the command. On Windows an isolated command is treated like one without isolation so far, and extensions and servers do not hold it.

### After reading

- **Text that a hook adds** (2027-01-02): a hook command of the person's own settings speaks as the person, also when it adds to their message. A project's hook or an organization's that adds to the message does not: that text counts like another agent's message. What an extension or a web address answers is outside content.
- **What counts as reading a file**: `read_file` and `grep_files`. So does a command that reads a secret file (`cat .env`, owner answer 2027-01-01); what any other command prints does not count.
- **Files** (2026-12-24): "사용자가 보낸 대화나 본인 컴퓨터가 맡긴 일에서는 파일을 읽었다는 이유만으로 다시 묻지 않는다. 작업 폴더 안의 되돌릴 수 있는 파일 수정과 격리된 명령은 읽기 전과 같은 규칙을 따른다. 웹, 외부 도구, 다른 에이전트에서 온 내용이 섞인 차례와 보호 파일, 폴더 밖, 네트워크, 격리되지 않은 셸은 지금처럼 묻는다."
- **Isolated project work** is out of that last sentence (2026-12-31, "묻지 않기"), also after pasted text or an attachment in the person's own message, and so is, in Allow or with nobody there for a schedule whose files switch is on, a restorable edit in the project (owner answers 2027-01-01). Deleting, moving and copying with the file tools counts as an edit; what cannot be restored still asks. A command that only makes a new folder inside the project goes on in Allow, and with nobody there where the mode runs it.
- **Allow** (2026-12-24): "허용 모드에서는 파일을 읽었다는 이유만으로 묻거나 거부하지 않는다. 사람이 없는 실행과 격리되지 않은 명령도 읽기 전과 같은 규칙을 따른다. 웹, 외부 도구, 다른 에이전트에서 온 내용이 섞인 차례와 보호 파일은 지금처럼 다룬다."
- **Allow, project work** (2026-12-31): "허용 모드에서도 웹이나 확장, 다른 에이전트의 내용을 읽은 뒤 격리된 프로젝트 작업은 기본 모드와 같게 묻지 않는다."
- **Outside the folder** (2026-12-24): "파일을 읽은 뒤 작업 폴더 밖의 파일을 고칠 때 묻는 카드에서도 '이번 대화 동안 허용'을 고를 수 있다." Not for a deletion, a protected or a secret file.
- **Messages of another agent**: in a turn that one started or joined, project work asks once too.
- **Goals** (owner answer 2027-01-02): a turn that goes on with a goal is judged as a message of the conversation it belongs to.

### Commands in isolation

- **Programs** (2026-12-25): "격리된 셸이 프로젝트 폴더에서 빌드, 테스트, 스크립트처럼 Ave가 내용을 모르는 프로그램을 실행할 때는 묻지 않는다. 프로젝트 밖에 쓰는 명령, 보호된 파일, 새 네트워크 접속, Ave가 읽어 낼 수 없는 명령은 지금처럼 묻는다."
- **Code in the command** (2026-12-31): "격리된 셸에서는 명령에 직접 적은 코드도 스크립트 파일과 같게 묻지 않는다."
- **Temporary folder**: an isolated command may write to the system's without a question.
- Background starts and scripts run through a shell (`bash build.sh`) do not ask either (owner answer 2027-01-01).
- **Moving and copying** (2026-12-25): "격리된 셸에서 프로젝트 안의 파일을 `mv`나 `cp`로 옮기거나 복사할 때는 묻지 않는다. 같은 이름의 파일을 덮어쓸 때도 같다. `*` 같은 패턴을 쓰거나 프로젝트 밖으로 나갈 때는 지금처럼 묻는다."
- **Node, Bun, Python** (2026-12-31): "Windows의 격리된 셸은 이 컴퓨터에 설치된 Node, Bun, Python 폴더를 읽고 실행할 수 있다. 그 폴더에는 쓸 수 없고, 로그인 정보가 들어 있을 수 있는 설정 파일은 읽을 수 없다."
- "Any other kind" in the table: statements for a database, container programs, tools that work on a server, publishing, destructive forms (`rm -rf`, `git clean`, `terraform destroy`), an assignment that changes which program starts, and every option Ave cannot read. Joined commands, and text for a shell that Ave can read (`bash -c`), are judged part by part, like the commands themselves.
- **Deny rules** and ask rules also judge the text that a command hands to another shell; allow rules judge the command as written (2027-01-02). If Ave cannot tell whether a deny rule matches, it refuses; whether an ask rule matches, it asks. A deny rule on a command judges command lines, not code: what a script file or an interpreter's code (`python3 -c`, or a here-document for Python; not one for a shell) starts is not read, and the words given to a script file are free. What holds code back is the isolation. The rows on secret files are alike: they cover a command that names the file, also by a shell pattern (`cat .env*`) or in text handed to a shell. A search through folders (`grep -r`, `rg -g '.env' x`) or a script may still read one it passes while a person is there. With nobody there the isolation refuses reading and changing one, and the result names the file and the reason (2027-01-01, "막고 이유를 알리기"). Programs still read `.npmrc` (2027-01-02, "프로그램은 읽게 두기"), and key files in a project folder named for tests (2027-01-02, "테스트 폴더의 키는 열기").

### Git

- **New repository** (2026-12-24): "허용 모드에서는 아직 저장소가 없는 폴더에 새 저장소를 만드는 일을 묻지 않는다. 이미 있는 저장소의 보호 파일은 지금처럼 묻는다."
- **Everyday work** (2026-12-24): "허용 모드에서는 이미 있는 저장소에서도 담기, 커밋, 브랜치, 병합, 받기, 올리기와 작성자 이름·메일 설정을 묻지 않으며, 사람이 없어도 같다. 훅과 그 밖의 설정, 기록을 지우거나 덮어쓰는 git 명령은 지금처럼 묻는다."
- This holds with isolation on or off, and includes the connection to the repository's own server (owner answer 2027-01-01). With nobody there, a repository's pre-push hook runs in the isolation and the push goes out only when it passes; a push with `--no-verify` is refused. The address must have been in the repository before the conversation began, or a saved rule allows its host; a conversation reopened with a summarized beginning needs the saved rule.
- **`git init` and `git clone`, isolation on, a person there**: where the isolation can create the repository, the table's row holds. Where it cannot (Windows, and PowerShell on any system), the isolated command is refused with that reason; the model then asks to run it outside, and that request gets the answer of the same row.
- **Git Bash on Windows** asks for Git in every mode, commits in Allow too.
- **Enclosing repository** (2026-12-13): in a project without its own repository, isolated Git may read the repository around it and write its history, not its settings or hooks. A switch, on at first, ends that.
- **Linked worktree** (2026-12-06; 2027-01-01, "확인되면 열기"): when the project is a linked worktree, and it and its main repository name each other, checked again right before each start, an isolated command on macOS and Linux can commit there. It may write four folders of that repository: the worktree's own Git folder, `objects`, `refs/heads` and `logs/refs/heads`. As in the project's own repository, it can also move or delete branches there and delete stored commits. Hooks, settings, `packed-refs`, other worktrees and the main checkout's files stay closed, and any doubt keeps all four closed. On Windows an isolated command may only read that repository, and a commit there cannot run in isolation.
- With nobody there and no isolation, such a line may also hold `cd`, `git status`, `git diff` and `git log`; any other command in it needs its saved rule (2026-12-25).

### Isolation

- Isolation is on by default. A stored "off" stays off. Each launch is proven anew; an unproven one names its cause and never becomes a silent host run.
- **Not proven**: the card offers this time, or this conversation if nothing else asks once. "This conversation" covers its later commands too; dangerous deletions, protected files and deny rules keep applying, and leaving the allowed folders still asks (owner answer 2027-01-01). A saved rule that matches the command exactly replaces the card while a person is there.
- **Git Bash on Windows** is never isolated, so no rule on isolated work applies to it, and every command is approved in every mode, except a plain `pwd` or `echo` and Git reads that Ave has verified. Its card offers the command for this conversation or as a saved project rule (2026-12-03: “승인 후 실행”, “정확+접두사”). Such a rule also works with nobody there.
- **Over the person's remote connection** (2026-12-24): “다만 사용자가 원격 연결로 연 대화에서는 그 대화를 연 컴퓨터에 카드가 뜨고, 컴퓨터 앞에 있을 때와 같게 이번 명령 한 번 또는 이번 대화 동안 허용할 수 있다.”
- **Off for one conversation** (2027-01-02): on macOS and Linux the person can choose that, here or from a paired computer of their own. Chosen there, it ends with the pairing. It answers no card and passes to no helper.
- While Ave's own folder cannot be proven private, or its content waits for the person's review, nothing saved stands in for isolation.

### Nobody there

- **Both columns count**: with nobody there, what would ask by the column before it is refused. Command-line Allow runs still do everyday Git, read web pages and use extension tools then.
- **Back to the model** (2026-12-24): "승인할 사람이 없어 거부된 호출은 이유와 함께 모델에게 돌려주고, 차례는 계속된다. 같은 호출은 다시 시도하지 않는다."
- **Builds of a schedule** (owner answer 2027-01-02): [see there](#templates-and-schedules).
- **Project files** keep being read in Default and Auto, and no tool or command that names a **secret file** reads it, whatever started the run (owner answers 2027-01-01; for searches and scripts see [Commands in isolation](#commands-in-isolation)).
- **Allow, files** (2026-12-24): "허용 모드에서는 사람이 없어도 작업 폴더와 허락한 폴더 안의 파일 수정을 저장된 승인 없이 한다. 보호 파일과 비밀 파일은 지금처럼 거부한다." Deleting, moving, copying and unpacking count as changing the place they write to or remove from.
- **Command-line runs with Allow** (2026-12-31): "명령줄에서 허용으로 실행한 작업은 앞에 사람이 없어도 격리된 명령을 묻지 않고 실행한다. 프로젝트 밖, 보호된 파일, 새 네트워크 접속은 거절한다." Only the one turn the owner starts here counts, not a stored Allow mode, a helper or a schedule. The refusal of new connections is for shell commands; web pages and extension tools run. Such a run reads files outside the project (owner answers 2027-01-01).
- **Their files** (2026-12-31): "명령줄에서 허용으로 실행한 작업은 웹이나 파일을 읽은 뒤에도 프로젝트 안의 파일을 묻지 않고 읽고 고친다. 보호된 파일은 거절한다. 확장 기능이나 다른 에이전트의 내용을 읽은 뒤에도 같다."
- Such a run still refuses tools that work on a server (`gh`, `aws`, `kubectl`, `ssh`) unless they only read, database clients, container programs, publishing, commands that a rule names, and commands that no isolation holds, apart from everyday Git. Once outside content counts, it also refuses commands that delete.
- **Getting an address, sending project files** (2027-01-02): "모드대로", "모드의 연결 규칙대로". One isolated `curl`, `wget` or web cmdlet, alone in its line, that only gets what an address holds or that sends ordinary project files it names, also behind `cat FILE |` or with `< FILE`: Default refuses, Auto asks the reviewer, Allow runs it. In a stage it must also stand in the confirmed list. A command-line run does it only when it was started with Allow. After a page and a file it is refused, in Auto already after a file, except in such a command-line run. Its connection follows its own row. Getting writes no file, so `wget` counts only with its output to `-` or with `--spider`; a time limit, output to `/dev/null` and `cd FOLDER &&` before it change nothing. An address that carries a secret or hidden data is refused, by the check that `web_fetch` uses. A header is not checked: it is the ordinary way to sign in to a service. Any other line that looks like an upload is refused, and the refusal says to send the file in a command of its own. A command that names a secret file is refused.

### Network, browser and apps

- **Addresses the person wrote** (2026-12-31): "사용자가 메시지에 직접 적은 내 컴퓨터의 웹 주소는 그 대화에서 묻지 않고 접속한다." "주소 하나만 붙여 넣은 것도 직접 적은 것으로 본다. 다른 글과 함께 붙여 넣은 주소는 보지 않는다." "직접 적으신 집 안 네트워크 주소도 내 컴퓨터 주소처럼 바로 열까요?" yes (2027-01-02): 10/8, 172.16/12, 192.168/16 and IPv6 unique-local, written as an address; a name that leads there does not count. Exactly that host and port. An address in the task text of a schedule counts for that schedule's own runs, in every mode and with nobody there, when the person wrote the text or saved it as it stands in Ave's window (2027-01-02); a text that an agent changed since does not. One plain command in the isolated shell that only gets such an address (`curl`, `wget`, also behind `timeout`, `nice` or `nohup`, with no variable in front) runs in every mode too, in the chat and in the schedule; one that sends something (a body, a file, an upload) follows its own rule. What such a get carries in its address is not checked. Helpers, template stages and other conversations do not have it. Any other address of this computer is refused.
- Private addresses that the person did not write are new connections, remembered at most for the conversation. Link-local, metadata and multicast addresses are refused.
- **Agent's browser** (2026-11-08): the card for a new site offers this site, any site, or no, for this conversation. Helpers do not inherit it. Uploading a file there asks once.
- **One answer** (2026-12-11): "fetch 는 두개를 묶도록하자. 그게맞겠다". Allowing this site also answers `web_fetch` to it, and the other way round; "any site" does not.
- Scripts in a page (`browser_eval`) and fetches from it (`browser_fetch`) need this exact site allowed and a person there (2026-12-17). Browser steps written as code are judged one by one.
- **The person's tabs and terminal** (2026-11-02) share one choice per conversation: 이 세션 모두 허용, 오토, 모두 질문. Deny and ask rules, sign-in, payment and the upload check come before it. What the person types there is never asked.
- **Other programs** (2026-12-10, "원격 사용자도 응답 가능"): only listed commands. Changing the chat model counts as reversible only while another model reviews.
- **Sharing a link** (2026-12-24): 아티팩트 링크 공유: 사용자가 직접 누른 때에만 그 아티팩트 하나를 ngrok 링크로, 프라이빗은 임시 번호를 아는 사람만, 퍼블릭은 링크를 가진 누구나 볼 수 있게 열고, 사용자가 중지하거나 정한 시간이 지나거나 Ave가 끝나면 닫는다. 짝지은 내 컴퓨터의 원격 연결에서 직접 누른 것도 포함한다. 그 밖의 LAN·Funnel·공개 링크는 계속 거부한다.

### Extensions, MCP servers and skills

- **Hooks of an extension**: none runs before the person approves it with the command it runs in view. For a plugin that is a box on the installation page, not ticked at first; for an extension with its own code, "Use" on its page after the installation ([their start](#cards-and-answers)).
- **Installing is consent** (2026-12-24): "3번으로 가고 설치하는 행위가 동의하는 행위로 되게 처리하면 될 듯. 설치 페이지에 보여주도록 하고. 그래도 될까?" It covers the background effects the page showed. What an update adds is open until the person allows it; anything else in the background is refused.
- **Notices** (2026-12-25): "익스텐션이 선언하고 사용자가 허용한 알림은, 모델이 부른 도구 안에서 보내도 묻지 않는다." Every other effect inside a tool call is judged by itself.
- **Skills** (2027-01-01): "스킬은 설치할 때만 묻고, 설치된 뒤에는 묻지 않고 불러온다." "MCP 서버가 제공하는 스킬은 내용이 바뀌면 묻는다." A project's own skills load once the person trusts the project.
- **Extension pages** (2026-12-24): 설치한 확장의 화면이 그 확장 자신의 도구를 부를 때는 묻지 않는다. 확장이 되돌릴 수 없다고 적은 도구, 다른 확장이나 Ave의 도구, 모델이 부르는 호출은 지금처럼 다룬다. (2026-12-25): "확장 화면이 대화에 글을 넣거나 Ave나 다른 확장의 도구를 부를 때는 지금처럼 확인한다."
- **Read-only** is what the extension declares; each effect of the tool is still checked.
- **MCP servers from the marketplace** (2026-12-25): 조직 정책이 없거나 사용자 승인 서버를 허용하면, 마켓플레이스에서 MCP 서버를 설치하는 것이 그 서버를 쓰겠다는 승인이다. 조직 정책이 금지하면 지금처럼 거부한다. The page also says when the server will run without isolation here; its starts then do not ask (owner answer 2027-01-01).
- **Their data** (2026-12-25): "격리한 MCP 서버는 자기 데이터 폴더에 쓸 수 있다. 다른 서버의 데이터 폴더와 자기 프로그램이 있는 폴더에는 쓸 수 없다."
- **Isolation per server** (2026-12-18): "on" waits for the proof and is refused without it; "off" needs the owner's choice for exactly this definition and the owner at this computer at each start. An isolated server reaches only the addresses and the one folder approved for it in Settings; anything else is refused, never asked.
- **Starts without isolation**: each card is for one start. On Windows, where the container itself cannot hold a program, the person may also trust its exact definition, here or on a paired device or computer of their own (2027-01-02). Required isolation without a proof never starts.
- **An approved folder** (2026-12-17, "승인한 폴더만 허용 (권장)") gives one extension reading in that one folder, until withdrawn.
- **Ave's own background features on Windows** (2026-11-25) run without isolation; a switch, on at first, ends that.
- **Document engine** (2026-11-28): installed like any app, it runs without isolation, Windows included, and gets only copies.

### Remote people and computers

- **Own account only** (2026-11-02, 본인 계정만 연결 허용). The owner over a remote connection has the same rules and answers as at this computer.
- **Paired computer** (2026-12-24): 내 컴퓨터 원격 연결: 같은 Tailscale 계정이고 양쪽 화면에서 여섯 자리를 확인해 짝지은 본인 컴퓨터는, 끊거나 30일 동안 쓰지 않을 때까지 이 컴퓨터의 모든 프로젝트와 대화를 열고 새 대화를 시작할 수 있다. 연 대화마다 원격 사용자로 묶이며 순서는 그대로다.
- **Cards there** (2026-12-24, 2027-01-02): 원격 연결로 연 대화의 승인 카드는 그 대화를 연 컴퓨터에 뜨고, 사람은 이 컴퓨터 앞에 있을 때와 똑같이 답한다. 호스트 셸, 에이전트의 터미널 명령, 로그인된 탭, 새 사이트, 격리 없이 시작하기도 포함한다. 짝지은 본인 기기의 페이지에서도 같다. 격리 끄기도 짝지은 본인 컴퓨터에서 할 수 있다. 권한 모드와 규칙 변경, 확장 설치, 짝짓기는 이 컴퓨터 앞에서만 허용하고, 페이지에서는 거부할 수 있다.
- **Terminals there** (2026-12-24): 짝지은 본인 컴퓨터에서 사람이 원격 연결의 터미널에 직접 입력한 명령은 이 컴퓨터 앞에서 입력한 것과 같이 승인 없이 실행된다. 원격 연결 화면은 사람만 조작하며, AI 에이전트는 그 화면을 읽거나 대신 조작하지 않는다.
- **Ending it** (2026-12-24): 원격 연결을 끊으면 그 컴퓨터에서 연 터미널을 닫고 그 컴퓨터에서 시작한 대화 차례를 중단한다.
- **Jobs** (2026-12-23): 맡긴 일: 짝지은 본인 컴퓨터에서 사용자가 직접 써서 보낸 일은, 허용한 폴더에서 새 백그라운드 대화를 시작할 수 있다. 원격 사용자와 같은 순서를 따르되 허용 모드 대신 기본 모드로 돌고, 질문은 받는 컴퓨터에만 뜨며, 그곳에 사람이 없으면 거부한다. 짝을 끊으면 그 컴퓨터가 맡긴 일도 중단한다. (2026-12-31): "본인 컴퓨터가 맡긴 일에서도 격리된 빌드, 테스트, 스크립트는 묻지 않는다. 그 컴퓨터 앞에 사람이 없어도 같다." Restorable edits in its folder run as in a conversation.
- **Worker connection** (2026-12-24): 작업자 연결: 사용자가 이 컴퓨터에서 직접 허용한 내 다른 컴퓨터만 이 컴퓨터의 Ave에 일을 맡길 수 있다. ngrok으로는 사용자가 정한 시간 동안만 열고, 일회용 키로 연결한 컴퓨터가 종단 간 암호화해 보낸 요청만 받으며, 고른 폴더 밖이나 대화 화면, 승인 응답, 설정에는 닿지 않는다.

### Helpers

- **Answers** (2026-12-24): asked "대화에서 '이번 대화 동안 허용'한 폴더와 파일은 그 대화가 부른 도우미 에이전트도 다시 묻지 않고 고치게 할까요?", the owner said "고치고". Allowed commands hold there too, and an answer on the helper's card is the conversation's answer.
- **Edits** (2026-12-25): "대화를 위해 일하는 하위 에이전트가 작업 폴더 안에서 되돌릴 수 있게 고치는 것도 대화가 직접 고칠 때처럼 묻지 않는다." Isolated project work likewise.
- **Reports** (2026-12-25): "대화를 위해 일하는 하위 에이전트가 파일만 읽고 보고한 내용은 대화가 파일을 읽은 것과 같이 다룬다." Any other report is outside content; a helper inherits its caller's outside content.
- **No isolation** (2026-12-25): "격리 없이 실행을 허용한 것은 도우미에게 이어지지 않는다."
- A helper of a schedule, a template or another computer inherits no answers, and no helper inherits the choice for the person's tabs and terminal.

### Templates and schedules

- **A schedule in an open chat** (owner answer 2027-01-01, "내 메시지와 똑같이"): if a window shows the chat when the run starts, the task of its schedule counts like the person's own message: that chat's mode, its answers, the ordinary columns, and the ordinary rules after outside content. Its files switch means nothing there. Closing the window later changes nothing, and a card waits, as for the person's own message. If no window shows the chat at the start, it runs as with nobody there, without the chat's answers; if a window shows the chat by then, what would be refused asks there, where the person's own message would ask or run.
- **Files of a schedule** (owner answer 2027-01-01): where the person creates a schedule, the switch "이 프로젝트의 파일을 고칠 수 있음" decides whether its runs may change, delete and move restorable files in that project without asking with nobody there. It is on for a new schedule and off for one that existed before. Only the person sets it, in Ave's own window, also for a schedule an agent proposes. The person can turn it on or off later on the schedule itself. It holds also after the run read a web page or an extension answer, with a file read as well ("웹을 읽은 뒤에도 고치기"). It ends when the schedule's project changes or an agent rewrites its task, and re-attaching a template from a phone turns it off. Protected, secret and outside files stay refused, and a stage stays in its confirmed range.
- **Builds, tests and scripts of a schedule** (owner answer 2027-01-02, "실행하기"): "예약의 '이 프로젝트의 파일을 고칠 수 있음'이 켜져 있으면, 앞에 사람이 없어도 격리된 빌드, 테스트, 스크립트를 실행한다. 새 네트워크 접속은 모드대로 하고, 비밀 파일은 격리가 막는다." This holds in every mode, also after the run read a web page, and for a stage that may write in its whole workspace, since a program could write anywhere in it. The same line may read and print, and in Auto and Allow make folders and files as such a command could alone; with a change by Git (`git add`) it is refused. A command that itself copies or moves files, or writes its output to one, is no build: it keeps the answer it has without the switch. Ave cannot undo what a build or script changes, and the switch says so. `npm install` needs a new connection, so Default refuses it. On Windows all this stays refused until the isolation there closes secret files.
- **Reading by a schedule** (owner answer 2027-01-01, "묻지 않고 읽기"): a schedule reads the files of its project without asking, also with nobody there, with that switch on or off. The file tools and isolated commands that only read give the same answer, apart from commands that read below a folder ([Reading by command](#files-and-folders)). Secret, protected and outside files keep their rows. Once another agent's or an app's message joined the run, reading asks again, and is refused with nobody there.
- **Scheduled stages** (2026-12-25): "예약 실행 단계는 묻지 않는다. 확정된 범위 안에서만 움직이고, 명령은 지금 모드를, 파일 수정은 저장된 프로젝트 승인을 따른다. 허용 모드에서는 파일 수정에 저장된 승인이 필요 없다. 그 밖의 허용 규칙과 승인은 쓰지 않는다. 거부 규칙은 그대로 적용하고, 물어야 하는 것은 거부한다." How the run started decides, not who is there; its commands follow the table's last column.
- The confirmed range only narrows: local reads in the stage's workspace and named folders, named domains, and named tools, which the reviewer may still refuse. It never holds a host shell, secrets, sign-in, the person's tabs, or a change of settings.
- Nothing leaves a template run that a schedule started. Publishing, sending, pushing and buying become outputs approved one by one (2026-11-16). A schedule without a template follows the table, everyday Git work included ([Git](#git)).
- A run starts only from the exact version the person confirmed. Confirming, approving a plan or attaching a schedule is the person's own act, here or over their own connection; it lets stages start and allows no tool.
- Stages a person starts follow the table. "Allow for this run" holds for all stages of that run (2026-11-16).

### Cards and answers

- **For this conversation** (2026-12-25): "이번 대화 동안 허용한 폴더, 파일, 명령은 파일이나 웹, 확장의 내용을 읽은 뒤에도 다시 묻지 않는다. 격리되지 않은 명령도 같다. 아직 허용하지 않은 명령, 새 네트워크 접속, 다른 에이전트가 보낸 메시지가 섞인 차례는 지금처럼 묻는다." A command counts only in its exact text and folder, apart from the "not proven" card. It ends with the conversation or Ave's restart.
- **Who may answer "asks once" beyond this time**: that conversation answer; the card for an edit outside the folder after a file read; the "not proven" card; a trusted definition on Windows; everyday Git in Allow. Nothing else.
- **Never a card, then a refusal**: a refusal for form, such as a PowerShell line its tool cannot run, comes before any card, with a person there or not.
- **An answer counts only for the question shown**, checked again before it runs. A changed call, folder or program, or a withdrawn right, refuses it.
- **Reviewer** (2026-10-30): a low or medium risk runs. On high, the model accepts the refusal, quotes once a message in which the person allowed it, or asks for a card. Errors and repeated refusals go to the card. The reviewer never sees "asks once" and never overrides a rule.
- **A card nobody answers** (2027-01-02): "사용자의 설정에따라 질문카드를 영원히대기할지, 일정시간 이후에 닫히게 될지 설정하면 될일이지 중지버튼이 있을 필요가 없다." One setting holds for approval cards and question cards: close after 1, 5 or 10 minutes, or never, which is the default ("1번으로하고, 설정에서 10분뒤닫기 이후에 닫지않기를 두도록 합니다"). A card takes the setting when it opens; a later change leaves an open card alone. A card that closes unanswered is a refusal for that one call, as before. A card that never closes ends with the answer, the person's stop of the answer, the end of the run, or Ave's quit. Nobody there is refused at once, whatever the setting says. A command-line run's card follows the same setting and keeps its "nobody can approve" message to the model; the separate owner-away time is gone ("부재 중 자동 스킵" removed, owner 2027-01-02).
- **Hooks** may block a call or change its input; they never allow one. Their own start (owner decision 2027-01-03): "사용자가 확인했거나 설치할 때 승인한 훅은 바뀌기 전까지 Ave가 격리해서 시작할 때 묻지 않는다. 바뀐 훅, 격리되지 않은 시작, 격리가 허용하는 것보다 더 필요한 훅은 지금처럼 묻거나 거부한다." A hook that the person reviewed, or approved when installing it, starts in isolation without asking until it changes. A changed hook, a start without isolation, or a hook that needs more than its isolation gives is asked about or refused as now. The same holds with nobody there and after outside content; a template stage that a schedule started runs no hooks at all. Before it come deny and ask rules, secret files the command names, and deletions. Where the person turned extension isolation off, an approved extension's hook starts without a card, as now. For the person's own hook, "changed" means its definition or a file its command names, and its free start needs a hooks folder in which reviewed hooks name every file; for an extension's, any installed file. A file added to an extension's folder is never approved: an isolated start is refused, one without isolation is asked about. The hooks of a project ask at each start as any command does.
- **Safety filter**: 안전 필터: 모델에 전달되는 도구 결과를 숨기거나 표시할 뿐, 어떤 권한 결정도 바꾸지 않는다.

## Limits

- **Unknown never means allowed.** An effect Ave cannot read asks. A judge that does not answer (a broken rule file, a silent helper) refuses, and no person can waive that.
- **Checks and use**: a program already running as the same user can change a file between Ave's check and its use. Accepted.
- **Upload check**: it reads the command text and is no wall. With nobody there it refuses what the rule above does not cover. The wall is the isolation's own connection list; a host shell has none.
- **Allowed page scripts** can reach any network.
- **Installed marketplace packages** stay when the company's source policy changes; withdrawn versions are switched off.
- **Long-running isolated programs** keep the file limits of their start; per-platform gaps are in [architecture.md](architecture.md#ave-home-boundary-and-protected-name-mechanics).
- Where the code still differs, the [history](permission-decision-history.md#where-the-code-differs) lists it.
