# History of the permission decision tree

The [decision tree](permission-decision-tree.md) says what holds today. This file says what it replaced, how collisions were settled and what is still open. It grants and refuses nothing.

A change to the tree names the sentence it replaces. That sentence moves here in the same commit, with the date and the sentence that replaced it. Reasons and comparisons belong in the commit message, mechanics in the [design notes](permission-policy-design.md#notes-for-the-decision-tree). Older wordings are in Git; the last text before the rewrite of 2027-01-01 is `docs/architecture/permission-decision-tree.md` at commit `9b4270bb9a`.

## Owner answers of 2027-01-01

Given by card on the cases the rewrite left open.

| Case | Answer |
|---|---|
| Nobody there, Default or Auto: a second project file is read | Project files keep being read. |
| Command-line Allow run: a file outside the project, or a secret file, is read | Outside files are read, secret files are refused. |
| Auto, person there: a restorable edit in the project | Runs, as in Default. |
| Allow, after web content: the file tools delete, move or copy in the project | Runs like an edit; what cannot be restored and protected files keep asking. |
| A marketplace MCP server starts without isolation | Said at installation, not asked afterwards; required isolation without a proof still does not start. |
| Schedule, nobody there: files in its project | A switch where the person creates it, on for new schedules, off for existing ones. On: restorable edits, deletes and moves run. Protected, secret and outside stay refused. |
| Nobody there: a secret file is read | Never, whatever started the run. |
| A command reads a secret file, as `cat .env` | Counts like `read_file` on it. |
| "This conversation" on the card for missing isolation, then another command | Covers the later commands of the conversation; dangerous deletions, protected files and deny rules keep applying. |

## Collisions settled on 2027-01-01

The newer owner decision wins. What the code does was read as evidence only.

| Collision | Chosen | Why |
|---|---|---|
| A background start: same answer as in front (2026-12-04), or keeps asking (2026-12-31) | does not ask in isolation | owner answer 2027-01-01 |
| `bash build.sh`: a script, or a shell as the program | does not ask in isolation | owner answer 2027-01-01 |
| `git push` in Allow: "사람이 없어도 같다" (2026-12-24), or only without isolation (2026-12-25), or always refused (2026-12-31) | runs in all three; an overwriting force push is refused with nobody there | owner answer 2027-01-01 |
| The connection that Git needs: refused as new (2026-12-31), or part of fetching and pushing | part of it, to the repository's own server | follows from the line above |
| Command-line Allow run, new connection: all refused, or commands only | commands only | owner answer 2027-01-01 |
| The same run after outside content: web pages and extension tools | still run | the same answer names no exception |
| Edit after web content in Allow: asks with a person (2026-12-24), runs without (2026-12-31) | runs in both | owner answer 2027-01-01 |
| Loading a skill: a card for changed text (2026-11-02), or only at installation | only at installation; MCP servers' skills at changed text | owner decision 2027-01-01 |
| Deleting a drive root: once (2026-12-25), or never | never | owner decision 2027-01-01 |
| `cat` and `rg` in isolation after web content: a card, while `npm test` runs | runs | "묻지 않기" (2026-12-31) covers isolated project work, and reading is the mildest of it |
| Scheduled stage: its diagram (2026-11-16), or "명령은 지금 모드를, 파일 수정은 저장된 프로젝트 승인을" | the sentence | newer (2026-12-25) |
| The reviewer lets an unproven stage command run (2026-11-16), or "물어야 하는 것은 거부한다" | refused; the reviewer judges only named tools | newer (2026-12-25) |
| Job from the owner's computer, nobody there: read-only (2026-12-07), or builds and tests | builds, tests and restorable edits run | newer (2026-12-24, 2026-12-31) |
| Ending a pairing: delegated work goes on (2026-11-02), or stops | the computer's jobs and turns stop; helpers of a conversation here do not | newer (2026-12-23, 2026-12-24) |
| Jobs over ngrok: only verified accounts (2026-11-02), or a one-time key | the key, for jobs only | newer (2026-12-24) |
| Isolated work of a helper: only the conversation's own turn (2026-12-11), or the same | the same | newer (2026-12-24, 2026-12-25) |
| `.git` in isolation: never written (2026-11-24), or changed by everyday Git | changed by Git's own work only | newer (2026-12-24) |
| An isolated command that asks after a file read: once only, or for the conversation | the conversation too | the owner's "승인요청을 위험회피나 전가 수단으로 쓰지마" (2026-12-24) |
| An unreadable effect: "never allow" (2026-11-25), or runs in Allow inside isolation | runs there | same date; the table row names the case |
| `ls` on the host with nobody there: runs (2026-10-30), or needs a saved rule | needs the rule | newer (2026-12-07) |
| Upload signal, Allow, nobody there: runs by mode, or refused | refused | the only sentence on the case (2026-10-30) |
| Another address of this computer that nobody wrote: a card (2026-11-26), or refused | refused | newer (2026-12-31) |
| Git Bash card: only at this desktop, or also where the conversation was opened | both | newer (2026-12-24) |
| Programs Ave does not know, stored Allow mode, nobody there, not a command-line run | refused | the sentence on programs is for the person's own chat (2026-12-25), the other for command-line runs (2026-12-31) |
| Outside content "changes no permission decision" (2026-12-21), or causes a card | causes a card, once the turn has read a file too | newer (2026-12-24); "지금처럼" there meant this |
| `rm *.txt` in Allow: runs as an unknown path, or asks | asks once | the sentence on file patterns (2026-12-25) |

## Replaced sentences

| Date | Sentence or rule | Replaced by |
|---|---|---|
| 2026-10-30 | Auto's automatic skip of a card and the former mode "쓰기 허용" (stored `default`) | three modes, "3개로 합치기" (2026-12-11); a stored `default` is read as Default |
| 2026-10-30 | "known-safe read-only shell" runs in every mode, whoever is there | the host-shell rows (2026-12-07) |
| 2026-11-02 | Skill-load cards for every skill | the two skill sentences (2027-01-01) |
| 2026-11-16 | Edges of the unattended lane that let writes, commands and the reviewer pass in every mode | "예약 실행 단계는 묻지 않는다. …" (2026-12-25) |
| 2026-12-04 | "A background start takes the same walk as a foreground one" (as far as later text made it ask) | owner answer 2027-01-01 |
| 2026-12-07 | "A tainted turn … denies" for edits with nobody there | in Allow by the sentences of 2026-12-24 and 2026-12-31 and the owner answer 2027-01-01 |
| 2026-12-11 | "Everything else keeps its card: …" | the table of the tree |
| 2026-12-11 | A schedule asks as before also in an open chat | "내 메시지와 똑같이" (2027-01-01) |
| 2026-12-31 | With nobody there a new connection of an isolated command is refused in every mode; for command-line runs the sentence stays | "모드대로 하기" (2027-01-01) |
| 2026-12-24 | "웹, 외부 도구, 다른 에이전트에서 온 내용이 섞인 차례 … 지금처럼 묻는다", for isolated project work; the sentence itself stays | "묻지 않기" (2026-12-31) |
| 2026-12-24 | the same words, for restorable edits in Allow | owner answer 2027-01-01 |
| 2026-12-24 | the same words, for the project files of a schedule whose switch is on | owner answer 2027-01-01, "웹을 읽은 뒤에도 고치기" |
| 2026-12-25 | "It holds on a computer whose isolation is off" for Git in Allow with nobody there | owner answer 2027-01-01 |
| 2026-12-25 | "위험한 삭제 … 매번 한 번만 허용한다", for drive roots; the sentence itself stays | "드라이브루트삭제는 하네스수준에서 막읍시다" (2027-01-01) |
| 2026-11-25 | "each start is 질문†", for marketplace MCP servers whose installation said so | owner answer 2027-01-01 |
| 2026-11-25 | The session answer on the card for missing isolation "never satisfies an ordinary ask" | owner answer 2027-01-01 |
| 2026-12-06 | With nobody there, a project file is read only as long as the turn read nothing | owner answer 2027-01-01 |
| 2026-12-27 | Auto: "reviewer for attended requests with user intent" on a restorable project edit | owner answer 2027-01-01 |
| 2026-12-25 | "파일 수정은 저장된 프로젝트 승인을 따른다", for a schedule whose switch is on; the sentence itself stays | owner answer 2027-01-01 |
| 2026-12-31 | `copy_path`, `move_file` and `delete_file` "are refused there", after outside content in command-line Allow runs | owner answer 2027-01-01 |
| 2026-12-31 | "프로젝트 밖 … 거절한다", for reading files with the file tools; the sentence itself stays | owner answer 2027-01-01 |
| 2026-12-31 | "`git push` … always refused" in command-line Allow runs | owner answer 2027-01-01 |
| 2026-12-31 | "These keep asking: … a shell … as the program, background starts" | owner answer 2027-01-01 |
| 2026-12-31 | "새 네트워크 접속은 거절한다", for web pages and extension tools; the sentence itself stays | owner answer 2027-01-01 |
| 2026-12-24 | "격리 끄기 … 는 이 컴퓨터 앞에서만 한다"; the other three named there stay | "원격에서격리끄기도 가능하게해라" (2027-01-02) |
| 2026-12-03 | "on macOS and Linux the person at this computer can choose that", for a conversation without isolation | the same sentence of 2027-01-02 |
| 2026-12-03 | "the person at this computer may also trust its exact definition" | the same sentence of 2027-01-02 |
| 2027-01-03 | the start of every hook is asked about like any shell command, and reviewing a hook changes nothing in that | "Hooks" in [Cards and answers](permission-decision-tree.md#cards-and-answers), for hooks the person reviewed or approved when installing them |

"지금처럼" inside an owner sentence means the table of the tree as it stands now, not the day the sentence was written.

## Dates of the mechanisms

| Date | Decision |
|---|---|
| 2026-10-29 | The tree is approved. |
| 2026-10-30 | Modes match the equivalent modes of the reference hosts; the model's choice after a high risk; upload check; "우리도 맞춰" (read-only tools), "클로드에 맞춰" (other MCP tools), "질문 1회" (outside writes). |
| 2026-11-02 | Own account only; remote owner equals local owner; isolation on by default; one choice for tabs and terminal; delegated sessions. |
| 2026-11-04, 2026-11-16 | Work approvals, templates, schedules, stage workspaces, requested outputs, breaker per stage. |
| 2026-11-06, 2026-11-08 | Read-only declarations; agent browser sites; the card for missing isolation. |
| 2026-11-13 | A person may re-judge one static finding as medium. |
| 2026-11-24, 2026-11-25, 2026-11-27 | Unknown judge, effect and boundary; protected names; extension starts per platform. |
| 2026-12-03 to 2026-12-07 | Git Bash, conversation without isolation, background blocks, rows for nobody there, verified Git reads ("이 PR에서 검증 구축"). |
| 2026-12-10 to 2026-12-13 | App control, unattended failure report, work in the project folder, one grant for site and fetch, enclosing repository. |
| 2026-12-17 to 2026-12-23 | Approved folders, page scripts, browser code mode, MCP routes, Windows programs, extension dependencies, paired computers. |
| 2026-12-24 to 2026-12-31 | Allow mode, work after reading, project programs, command-line runs, addresses the person wrote. |
| 2027-01-01 | Drive roots, skills, thirteen answers by card, refusals for form before the card, this rewrite. |
| 2027-01-02 | Addresses of the home network that the person wrote. Replaces "Private addresses are new connections, remembered at most for the conversation." |
| 2027-01-02 | Addresses of this computer in a schedule's saved task. Replaces "Helpers, schedules and other conversations do not have it." |

## Where the code differs

Checked against commit `9b4270bb9a` and the open changes for the owner answers of 2027-01-01 (#1526, #1527, #1528 and those that follow). What those close is left out.

1. PowerShell in isolation: an unquoted `*.ts` as a path asks, code with `:`, `<` or `>` is refused, and method calls are refused only after the card. Going through subfolders was asked for by the owner on 2027-01-01: "하위폴더까지 흝을 수 있어야 함." A listing (`-Recurse`, `-Depth`) runs since #1533; `findstr /s` is still refused, and so is a PowerShell search of subfolders with nobody there.
2. With a person there, `git config user.name` is refused in isolation until the command asks to run outside it.
3. Windows, until the change named in 1: scripts started through `cmd` and `powershell -File`, redirects and some cmdlets that edit, and `$env:TEMP` do not get the answers of the tree yet.

## No rule yet

Starting a helper, creating a schedule and messaging another agent; reading MCP resources and prompts; requests an MCP server makes itself; who may answer the permission-mode card when another program caused it; whether a turn started by a suggestion counts as sent by the person; what hooks do when the check of the isolation never ends.
