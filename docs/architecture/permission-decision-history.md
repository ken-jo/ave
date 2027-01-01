# History of the permission decision tree

The [decision tree](permission-decision-tree.md) says what holds today. This file says what it replaced, how collisions were settled and what is still open. It grants and refuses nothing.

A change to the tree names the sentence it replaces. That sentence moves here in the same commit, with the date and the sentence that replaced it. Reasons and comparisons belong in the commit message, mechanics in the [design notes](permission-policy-design.md#notes-for-the-decision-tree). Older wordings are in Git; the last text before the rewrite of 2027-01-01 is `docs/architecture/permission-decision-tree.md` at commit `9b4270bb9a`.

## Questions for the owner

Until an answer arrives the tree shows the rule in force and marks it ❓.

| ❓ | Case | In force now | Recommendation |
|---|---|---|---|
| 1 | A schedule in Default reads `a.md`, then `b.md`, with nobody there. | The second read is refused; in Allow it runs. | Let reads in the project run in every mode. A job that may read one file is useless without the second. |
| 2 | A command-line Allow run reads `~/notes.txt` outside the project, or `.env`. | Both run through the file tool; the same `cat` is refused. | Let the ordinary file run, refuse the secret one, and give `cat` the same two answers. |
| 3 | Auto, person there: the agent edits a project file that can be restored. | The reviewer looks first and may cause a card; in Default the same edit runs. | Let it run. Auto should not ask more than Default. |
| 4 | Allow, person there: after reading a web page the agent deletes, moves or copies a project file with the file tool. | Asks once; an edit of the same file runs. | Treat it like the edit wherever it can be restored. |
| 5 | An MCP server installed from the marketplace starts on a computer that has no isolation. | Each start asks once, though "설치하는 것이 그 서버를 쓰겠다는 승인이다". | Show "runs without isolation here" on the installation page and do not ask at the start. |
| 6 | No isolation, Default: the person answers "this conversation" on the card; the next command is `make`. | It asks again, because the answer covers only the missing isolation. | Let the answer cover later commands, except what asks once for another reason. |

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
| Outside content "changes no permission decision" (2026-12-21), or causes a card | causes a card | newer (2026-12-24) |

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
| 2026-12-24 | "웹, 외부 도구, 다른 에이전트에서 온 내용이 섞인 차례 … 지금처럼 묻는다", for isolated project work; the sentence itself stays | "묻지 않기" (2026-12-31) |
| 2026-12-24 | the same words, for restorable edits in Allow | owner answer 2027-01-01 |
| 2026-12-25 | "It holds on a computer whose isolation is off" for Git in Allow with nobody there | owner answer 2027-01-01 |
| 2026-12-25 | "위험한 삭제 … 매번 한 번만 허용한다", for drive roots; the sentence itself stays | "드라이브루트삭제는 하네스수준에서 막읍시다" (2027-01-01) |
| 2026-12-31 | "`git push` … always refused" in command-line Allow runs | owner answer 2027-01-01 |
| 2026-12-31 | "These keep asking: … a shell … as the program, background starts" | owner answer 2027-01-01 |
| 2026-12-31 | "새 네트워크 접속은 거절한다", for web pages and extension tools; the sentence itself stays | owner answer 2027-01-01 |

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
| 2027-01-01 | Drive roots, skills, four answers by card, this rewrite. |

## Where the code differs

Found by running 19,688 cases against commit `9b4270bb9a` and by reading. Each needs a change in the code or an answer above.

1. Background starts and `bash build.sh` ask in isolation.
2. Everyday Git in Allow with isolation on: refused with nobody there, `git push` also in command-line runs; setting the author name is refused for everyone.
3. Unpacking an archive outside the project runs in Allow with nobody there; deleting, moving and copying there did too.
4. In Allow with a person there, an edit after web content and a file read asks once.
5. After web content and a file read, `cat`, `ls` and `rg` ask once in isolation, and a second web page or an extension tool is refused in command-line Allow runs.
6. Web content alone changes no answer; the question appears only after a file read as well.
7. The same outside file asks once when it is written with `..` and follows the mode when written in full.
8. A command over the analysis limit ends in an error in isolation instead of the card.
9. A PowerShell deny rule that cannot be checked refuses only over the limit or when the text cannot be parsed.
10. In Auto with nobody there, deleting, copying and moving project files ran without a saved approval.
11. A paired phone gets a card for `npm test` in isolation; a paired computer does not.
12. In isolation, `rm *.txt` asks once in Allow; the row for other commands lets it run.
13. PowerShell: an unquoted `*.ts` as a path asks; code with `:`, `<` or `>` is refused; `-Recurse` listings and method calls are refused after the person allowed the card.

The code also decides what no rule says: `sudo`, `su`, `doas`, `eval` and `curl … | sh` are refused before any card; writing to the system's temporary folder from isolation does not ask; only the file-reading tools, not `cat`, count as having read a file.

## No rule yet

Starting a helper, creating a schedule and messaging another agent; reading MCP resources and prompts; requests an MCP server makes itself; who may answer the permission-mode card when another program caused it; whether a turn started by a suggestion counts as sent by the person; what hooks do when the check of the isolation never ends.
