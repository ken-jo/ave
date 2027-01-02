import { inline, type Inline, type Release } from "./changelog.js";
import { enclosingRepository, extensionApproval, hostApproval } from "./permission-copy.js";

/**
 * The English release notes the English pages show. The repository's
 * CHANGELOG.md is written in Korean; each entry here is the same release's
 * items, in the same order, rewritten as a headline and short bullet points.
 * Text in `backticks` renders as code.
 *
 * `englishRelease` ties the two together: a release in CHANGELOG.md without an
 * entry here, different block kinds, or per-list item-count mismatches
 * fails the build, so the English page cannot fall behind or drift.
 */

interface EnItem {
  title: string;
  points: string[];
}

type EnBlock =
  | { kind: "h3"; text: string }
  | { kind: "list"; items: EnItem[] };

const EN: Record<string, EnBlock[]> = {
  "v0.18.0": [
    {
      kind: "h3",
      text: "Before you update"
    },
    {
      kind: "list",
      items: [
        {
          title: "If you use Memory MCP from the marketplace, copy its file before you approve the update",
          points: [
            "The new Memory MCP keeps its graph in `mcp-data/memory-mcp/memory.jsonl` in Ave’s data folder and needs Ave 0.18.0 or newer. It does not move your earlier graph, so without this file it starts empty.",
            "Stop Memory, back up the graph file you use now, copy it to that place under the name `memory.jsonl`, and only then approve the update.",
            "Unless you set another path, the earlier file is next to the installed server program, often inside the npm cache. If you are not sure which file it is, or a file is already in the new place, put the update off. The installed version keeps working.",
            "This is not the memory Ave uses in conversations; that one does not change."
          ]
        },
        {
          title: "Local Indexer 0.8.8 and later need Ave 0.18.0 or newer",
          points: [
            "Update Ave first; the marketplace then offers the new version.",
            "A folder you add is indexed right away. Documents you already indexed stay."
          ]
        },
        {
          title: "Ave now tidies memory while you are away",
          points: [
            "The update switches this on once, also if it was off before. Only when saved memories changed, they are sent to the model you set, which writes a new profile and new summaries. This can add model calls.",
            "The memories themselves stay, and you can undo a change in the memory panel. If you do not want it, switch it off in Settings → Agent setup; it then stays off."
          ]
        },
        {
          title: "If a schedule you already have changes files of its project, turn its switch on",
          points: [
            "In Default and Auto review, a schedule that runs with nobody there changes, deletes and moves files only with “Can change files in this project” on, apart from files that a saved project approval covers.",
            "The switch is on for a new schedule and off for one that exists. Turn it on in the schedule’s details; for a schedule with a template, attach the template again.",
            "Allow mode runs them as before."
          ]
        }
      ]
    },
    {
      kind: "h3",
      text: "New features"
    },
    {
      kind: "list",
      items: [
        {
          title: "Answer approval cards and questions on the phone page",
          points: [
            "Open a conversation on a phone paired with this computer, allow or refuse its approval cards and answer its questions there. The first answer counts, in the window or on the phone. If you paired it with the setup guide, turn on “Accept remote commands” at the computer.",
            "A text message you send from the phone during an answer waits and runs afterwards, and the page shows how many messages wait. A message with a picture cannot wait, so send it after the answer. If the answer to a picture did not start, you can send the same picture again.",
            "The page also lets you run that conversation’s commands without isolation.",
            "Changes of the mode or the rules, installing extensions and pairing can only be allowed at the computer; the phone can deny them. A page shared for viewing only gets no cards."
          ]
        },
        {
          title: "A schedule can change the files of its project and run its builds and tests",
          points: [
            "With “Can change files in this project” on, a schedule changes, deletes and moves files of that project without a question, also with nobody there. With its file tools it makes only changes that Ave can undo.",
            "Protected files, secret files and files outside the project stay as they are. Only a person can turn the switch on, in Ave’s own window.",
            "The same switch lets a schedule run builds, tests and scripts in the isolated shell, in every approval mode, also where it was on already. Ave cannot undo what a build or a script changes.",
            "New network connections follow the approval mode, so Default refuses `npm install`. On Windows, scheduled builds and tests with nobody there are not available yet."
          ]
        },
        {
          title: "Share a result through a link",
          points: [
            "Share an HTML page, a picture or Markdown through ngrok, either privately with a six-digit number or publicly for anyone with the link.",
            "HTML pages now open in the side panel."
          ]
        },
        {
          title: "Hand work to another of your computers",
          points: [
            "Connect it over Tailscale or ngrok in Settings → Connections and send it work for the folders you allowed.",
            "You can also open Ave on that computer in a window of its own."
          ]
        },
        {
          title: "Turn isolation off from another computer of your own",
          points: [
            "From a paired computer of your own you can run one conversation’s commands without isolation, or change the isolation of shell commands and extensions in Settings → Permissions.",
            "Isolation that you turned off for a conversation comes back when the pairing ends. A change in the settings stays.",
            "The approval mode, rules, installing extensions and pairing are changed only at the computer itself."
          ]
        },
        {
          title: "A model that fits the task",
          points: [
            "In Settings → Agent setup you can choose a model for easy tasks. By default one model still does everything.",
            "You can also pick a whole setup at once, or move yours to another computer as a file.",
            "A model picked in a conversation now applies to that conversation only."
          ]
        },
        {
          title: "One proxy setting",
          points: [
            "The address you enter in Settings → Connections → Proxy applies to models, web pages, updates, the marketplace and the programs Ave starts. This is the fix announced in the 0.17.0 notes."
          ]
        },
        {
          title: "A safety filter for outside content",
          points: [
            "Choose a model in Agent setup and it checks web, browser, MCP and extension results before the agent reads them. It is off until you choose one."
          ]
        },
        {
          title: "Undo covers sub-agents",
          points: [
            "Undoing a turn also takes back the edits of the sub-agents it started."
          ]
        },
        {
          title: "The isolated shell on Windows runs your installed Node, Bun and Python",
          points: [
            "Their install folders are opened read-only."
          ]
        }
      ]
    },
    {
      kind: "h3",
      text: "Fewer questions"
    },
    {
      kind: "list",
      items: [
        {
          title: "Project work in the isolated shell no longer asks",
          points: [
            "In Default and Auto review, builds, tests and scripts run in the isolated shell without a card.",
            "In the isolated PowerShell, sorting, filtering, counting, tables and blocks no longer ask either.",
            "The same holds for starting a command in the background and for shell scripts such as `bash build.sh`.",
            "It also holds for the sub-agents of an open chat, and when your message has pasted text or an attachment.",
            "`timeout 60 npm test`, `nice npm test` and `env CI=1 npm test` are judged like `npm test`, and a command no longer asks only because it is long.",
            "Writing outside the project, a variable that changes which program starts, such as `PATH`, protected files and new network connections still ask."
          ]
        },
        {
          title: "What you allowed is not asked again",
          points: [
            "A folder or file allowed for the conversation stays allowed after Ave has read a file, and for its sub-agents.",
            "One network connection no longer shows two cards."
          ]
        },
        {
          title: "Allow mode does not ask about everyday Git work",
          points: [
            "This covers add, commit, branch, merge, pull, push and creating a repository.",
            "Forced pushes, commands that overwrite history and changes to hooks still ask.",
            "Add, commit, branch, merge and creating a repository also run in the isolated shell with nobody there.",
            "`git push`, `pull` and `fetch` also run with nobody there, in a schedule too. They connect only to an address the repository had before the conversation began or one that a saved rule allows, and a push that overwrites or deletes something at the remote is refused.",
            "Pushing from a project with a pre-push hook then needs Git 2.40 or later.",
            "With nobody there, a fetch does not remove branches that are gone at the remote, and says so where the settings ask for it. Fetching into a branch that is checked out or being rebased is refused, and so is a pull that needs an interactive rebase.",
            "With nobody there, once a run has read outside content and a file, only a run started on the command line with Allow goes on with Git work."
          ]
        },
        {
          title: "Auto review makes edits that can be undone at once",
          points: [
            "A change to a project file that Ave can undo no longer waits for the reviewing model, as in Default."
          ]
        },
        {
          title: "An installed skill loads without a question",
          points: [
            "Ave asks once, when the skill is installed. Runs with nobody there load installed skills too.",
            "A skill that an MCP server sends still asks for each new text."
          ]
        },
        {
          title: "An address of this computer or your home network that you type yourself is opened without a card",
          points: [
            "Type an address such as `http://localhost:3000` or `http://192.168.0.5:3000`, or paste one address alone, and Ave can open it in that conversation, also with a `curl` or `wget` that only gets what it holds.",
            "An address pasted together with other text does not count.",
            "An address in a message from your paired phone counts too. A schedule opens an address that you wrote in its task. Open and save a schedule once if you already had it or if an agent proposed it."
          ]
        },
        {
          title: "Installing an extension allows the work its page lists",
          points: [
            "The separate approval after an install is gone, and an extension’s own page uses its own tools without asking.",
            "An update that adds work marks what is new."
          ]
        },
        {
          title: "Allow behaves like Default after outside content",
          points: [
            "After content from the web, an extension or another agent, Allow asked about isolated project work that Default runs without a card. It no longer does.",
            "Changing, deleting, moving and copying project files also goes on where Ave can undo it."
          ]
        },
        {
          title: "Text from a hook you set up yourself no longer makes Ave ask more",
          points: [
            "When a command hook from your own settings adds text to a message, later changes are judged as they are without the hook.",
            "Hooks of a project, an organization or an extension, and hooks that call a web address, still count as outside content."
          ]
        },
        {
          title: "A goal that goes on by itself is judged like your own message",
          points: [
            "Each step follows the same approval rules as a message you send in that chat. A goal goes on only while a window shows its chat."
          ]
        },
        {
          title: "Runs with nobody there keep reading the project",
          points: [
            "In Default and Auto review too, they no longer stop after the first file. Secret files are not read."
          ]
        },
        {
          title: "A command-line Allow run works without a person",
          points: [
            "A run started with `--exec-approve=allow` runs commands in the isolated shell and reads, edits, deletes and moves the files of its project, also after it read web pages or files.",
            "Writing outside the project, changing protected files, reading secret files and new network connections of shell commands are refused.",
            "Deleting or moving files outside the project and copying or unpacking to a place outside it are refused, like writing."
          ]
        },
        {
          title: "With nobody there, a command can read a web address or send project files",
          points: [
            "This is for schedules and for Ave started without a window, when one `curl`, `wget` or PowerShell web command in the isolated shell only gets what an address holds or only sends ordinary files of the project.",
            "The connection rule of the mode applies: Default refuses it, in Auto review the review model decides, and Allow runs it. For a template, the command must also be in the list you confirmed.",
            "A command-line run does it only when started with `--exec-approve=allow`, and sends files only to addresses that are already allowed.",
            "Secret files, protected files and files outside the project are not sent. A command that also does something else is refused.",
            "After both outside content and a file were read, and in Auto review after a file alone, only a run started with `--exec-approve=allow` still does it."
          ]
        }
      ]
    },
    {
      kind: "h3",
      text: "Approval cards and rules"
    },
    {
      kind: "list",
      items: [
        {
          title: "A card you have not answered stays open",
          points: [
            "Approval and question cards used to close after five minutes. They now wait for your answer.",
            "In Settings → Permissions you can let them close after 1, 5 or 10 minutes. The setting also holds for the cards of command-line runs. It replaces the time for when you are away: a time you saved there is carried over to the nearest choice, and one over 10 minutes becomes never.",
            "In a schedule that no window shows, the model chooses by itself instead of asking."
          ]
        },
        {
          title: "The approval card says in plain words why it asks",
          points: [
            "For a shell command it names the file or place that is the reason.",
            "For a path outside the project it says whether Ave wants to delete, move, copy or unpack, and which side lies outside.",
            "When isolation is only partial, it says what is blocked and what is open."
          ]
        },
        {
          title: "Review screens show what changed",
          points: [
            "For hooks, marketplace installs and updates, and extensions, they show what runs and when, where it comes from and what is different from last time, instead of long check codes.",
            "Buttons such as “Use” and “Do not use” say what happens."
          ]
        },
        {
          title: "Ave tells you about a hook that changed or cannot run",
          points: [
            "When an update changes an extension’s hook, the hook is switched off, and a notice names the extension, the hook and the version. Choose “Use” on the extension’s page to switch it on again.",
            "When a hook you set up yourself to check work in advance has changed, Ave refuses the work it checks until you confirm the hook or turn it off in Settings → Permissions.",
            "If a hook’s program is not on this computer, the list of hooks names the program and says what to do."
          ]
        },
        {
          title: "You can close a file or folder for reading",
          points: [
            "Save `Read(path)` as a deny rule, and Ave does not read or search that file, in every approval mode, with a person there or not.",
            "On macOS and Linux, saved `Read` and `Edit` deny rules also hold for isolated commands, scripts and tests, and for isolated extensions and MCP servers. On Windows they hold for Ave’s file tools.",
            "A command without isolation is refused only when it names the file. What you open or attach yourself, and versions stored in Git, are not covered."
          ]
        },
        {
          title: "With nobody there, programs in the isolated shell cannot open secret files",
          points: [
            "This holds for schedules and command-line runs on macOS and Linux, for files such as `.env`, private keys and stored sign-ins. The result of the command names the file and the reason.",
            "`.npmrc` stays open, because package managers need it."
          ]
        },
        {
          title: "Saved rules and the check of deletions also see a command inside another one",
          points: [
            "Saved ask and deny rules also apply to a command wrapped in another shell, such as `bash -c 'git push'`. Deny rules also apply to a command that a program such as `npx` or `uv run` starts.",
            "The message of a single `git commit` and the pattern of a single `grep` or `rg` are not taken for a command.",
            "A deletion that picks files by name, such as `find . -name '*.pyc' -delete`, follows the same rules as `rm`, so Allow runs it without a card."
          ]
        },
        {
          title: "The time limit of a command stands still while Ave asks about a new host",
          points: [
            "Before, the command could end before you had answered the card.",
            "If you let cards close, one command waits for answers up to 15 minutes in all. If nobody answers, the connection is refused and the command’s result names the host."
          ]
        },
        {
          title: "Deleting the root of a drive is always refused",
          points: [
            "No mode, setting or approval allows it. Folders below the root are handled as before."
          ]
        }
      ]
    },
    {
      kind: "h3",
      text: "Faster"
    },
    {
      kind: "list",
      items: [
        {
          title: "Searching file contents",
          points: [
            "On a Windows PC, a search that matches 1,000 files went from 14.9 to 1.1 seconds. With only a few matching files there is little difference.",
            "Runs with nobody there now search files together too. On a Mac, such a search over 40 files went from 294 to 218 milliseconds."
          ]
        },
        {
          title: "Isolated commands on macOS",
          points: [
            "In a command-line run the first command went from 1.20 to 0.36 seconds, later ones from 0.76 to 0.27 seconds.",
            "The shell is now prepared while the model is still answering. From one isolated command to the next request to the model it takes about 165 instead of 238 milliseconds."
          ]
        },
        {
          title: "Isolated commands on Windows",
          points: [
            "The rules for the files and folders a command may use are built once per command and then checked, instead of being built several times. If something changed in between, they are built again.",
            "A command that reads one small file went from 5.0 to 3.5 seconds in a project with 17,000 files, and from 2.9 to 2.7 seconds in a small project."
          ]
        },
        {
          title: "Command-line runs start sooner",
          points: [
            "On a Mac, the time from starting a run to the first request to the model went from about 1.8 to 0.9 seconds."
          ]
        },
        {
          title: "With a Claude or Codex sign-in, Ave runs all tool calls of an answer",
          points: [
            "Before, only the first one ran and the model had to ask again for the others, so such answers now need fewer requests. Three file reads in one answer take 2 model requests instead of 4.",
            "The approval rules still apply to each call."
          ]
        },
        {
          title: "The next step after reading files comes sooner",
          points: [
            "After an answer that only read files, Ave sends the next request without waiting for the disk.",
            "After a change or a command it still waits, as before."
          ]
        },
        {
          title: "Long answers and long chats stay smooth",
          points: [
            "Ave no longer processes the finished parts of a growing answer again, and it draws only the visible part of a long chat."
          ]
        },
        {
          title: "Starting with many chats",
          points: [
            "On a Windows PC, the first list of 100 chats of 1.4 MB each went from 0.6 to 0.02 seconds."
          ]
        },
        {
          title: "Opening the next document and moving many files",
          points: [
            "Opening a further Word, PowerPoint or Excel document went from 4.7 to 1.3 seconds, and moving 24 files at once from 1.5 to 1.2 seconds."
          ]
        },
        {
          title: "More of the prompt can come from the cache",
          points: [
            "New conversations share a longer common beginning, and the Claude subscription sign-in can reuse the unchanged part of a chat.",
            "Descriptions of tools that are rarely used are loaded only when needed.",
            "How much time and cost this saves depends on the model provider."
          ]
        },
        {
          title: "Less repeated work when many files are involved",
          points: [
            "A permission decision checks each folder and the settings once. On a Mac, preparing the read rules of an isolated command went from about 16 to 13 milliseconds.",
            "Keeping the undo record takes fewer forced writes to the disk: 5 instead of 6 for an answer with one edit, and 97 instead of 121 for one that moves 24 files.",
            "Undo works as before."
          ]
        }
      ]
    },
    {
      kind: "h3",
      text: "Fixes"
    },
    {
      kind: "list",
      items: [
        {
          title: "On macOS, Ave finds your installed programs when started from the Dock",
          points: [
            "`node`, `npm` and programs installed with Homebrew that work in your terminal also work in the commands, MCP servers and hooks that Ave starts.",
            "The same holds for a start from the Finder."
          ]
        },
        {
          title: "MCP tools of a package installed from the marketplace work",
          points: [
            "The tools of an MCP server that comes in a package can be used in a chat.",
            "If such a server has no connection, the page of MCP servers says whether its program is missing or it could not connect."
          ]
        },
        {
          title: "Stop ends an answer at once",
          points: [
            "This also holds while the model sends nothing. The part you already have stays."
          ]
        },
        {
          title: "What you read moves less when an answer ends or an approval card appears",
          points: [
            "Parts that were there only while something ran now have their place from the start.",
            "When an answer that used tools ends and its work group folds, the text below still moves up.",
            "The newest output line of a running tool now stands inside its row, so the chat does not move when it prints.",
            "In the terminal block, a command that failed or was stopped has its own colour and sign and no longer looks completed."
          ]
        },
        {
          title: "A summary in the wrong form no longer replaces the chat",
          points: [
            "When the model’s summary of a long chat is not usable, the chat stays as it is.",
            "Summaries now also cover the later part of long messages, and Korean chats are shortened before they reach the model’s limit."
          ]
        },
        {
          title: "A tool call the model got wrong no longer ends the answer",
          points: [
            "On the Claude sign-in, a made-up tool name or a wrong form ended the whole turn with advice to update. The model now gets the reason and can try again.",
            "After five rounds in a row with only unusable calls, Ave ends the turn and says why."
          ]
        },
        {
          title: "A goal stops when it runs into an error or makes no progress",
          points: [
            "If an answer ends in an error, or two steps in a row use no tool, Ave pauses the goal and shows whether the reason is an error, a usage limit or no progress. You can carry on with it from there.",
            "Before the model calls a goal reached, it compares each part of it with the present state."
          ]
        },
        {
          title: "A sub-agent stopped by a passing provider error goes on where it stopped",
          points: [
            "If the connection breaks or the provider is overloaded, Ave keeps the sub-agent, and it can go on from its saved conversation. Tool calls that had finished do not run again.",
            "An error that does not pass, such as a wrong key, still ends it."
          ]
        },
        {
          title: "Undo still works after Ave was ended in the middle of a file change",
          points: [
            "Before, undoing the files was refused for that message and for the earlier ones of the same chat."
          ]
        },
        {
          title: "Ave does not treat a file it cannot read, or a damaged one, as empty",
          points: [
            "If conversation history, the work board, the state of schedules or notifications cannot be read for a while, Ave does not write over them and reads them again later.",
            "Before Ave saves over a damaged file, it keeps a copy. This also covers conversations that can only be partly read and a damaged permission policy file.",
            "If a file with hooks or permission rules cannot be read, Ave tells you and refuses what that file may block until it can be read again. In Settings → Permissions you can confirm or disable a hook and set an unreadable file aside.",
            "A damaged file with the details of a sub-agent’s conversation no longer stops you from removing a project. Ave sets that conversation aside without deleting it, and search does not show it.",
            "A conversation whose details file is damaged opens without its project and model, and a copy of the file is kept."
          ]
        },
        {
          title: "Ave opens when there is a problem with its settings file or the list of extensions",
          points: [
            "While the settings file cannot be read, Ave sends no model requests, web searches or automatic jobs, and your message stays in the message box. It reads the file again every 30 seconds and tells you when it is back.",
            "If the settings file is damaged and Ave starts with defaults, it says so once and keeps the earlier file.",
            "If the list of extensions is damaged, Ave starts without extensions and says so in Settings."
          ]
        },
        {
          title: "A chat’s name and task list no longer get lost when both change at the same time",
          points: [
            "Before, when a chat was renamed while its task list was saved, one of them could fall back to its old value.",
            "A damaged file with a chat’s details is left as it is and not overwritten."
          ]
        },
        {
          title: "The marketplace problems named in the 0.17.2 notes",
          points: [
            "When a provider chosen before 0.15 cannot be confirmed, only that item is unavailable; everything else can be installed. Removing your only skill or agent no longer pauses installs, and finished updates are no longer counted.",
            "An extension you switched off stays off after an update."
          ]
        },
        {
          title: "MCP servers and LibreOffice end with Ave on macOS and Linux",
          points: [
            "They could go on running when Ave ended unexpectedly."
          ]
        },
        {
          title: "A connection you end is ended at once",
          points: [
            "This covers sharing with a phone and its pairing, Telegram and remote MCP servers, also when the change cannot be saved. Ave then tells you that it may connect again after a restart."
          ]
        },
        {
          title: "Isolated commands can commit in a linked Git worktree on macOS and Linux",
          points: [
            "This works when the worktree and its main repository name each other.",
            "Git’s clean-up after a commit is no longer cut off, which left a lock file behind. Ave does not delete a lock file that is already there."
          ]
        },
        {
          title: "On Linux, isolated commands start in folders whose names hold pattern signs",
          points: [
            "Names such as `app/[id]`, `{a,b}` or `all*` were read as patterns, and the command was refused."
          ]
        },
        {
          title: "On Windows, a chat made while Ave ran as administrator can be saved again",
          points: [
            "After such a run, an ordinary start of Ave could no longer save that chat."
          ]
        },
        {
          title: "After Ave was ended while deleting a chat, the list of chats comes sooner at the next start",
          points: [
            "Ave finishes the interrupted deletion by itself after the start.",
            "The record for undo stays until the deletion is complete."
          ]
        },
        {
          title: "A template’s task reads its own files after outside content",
          points: [
            "The file tool was refused there while a command such as `cat` went on. Both work now."
          ]
        },
        {
          title: "A program that could not start could, in rare cases, end other programs of the same user",
          points: [
            "This no longer happens."
          ]
        }
      ]
    },
    {
      kind: "h3",
      text: "Smaller improvements"
    },
    {
      kind: "list",
      items: [
        {
          title: "Finding files",
          points: [
            "Patterns such as `*.{ts,tsx}` and commands such as `ls *.txt` work, and a search by name without a hit says so.",
            "A search that takes more than 100 seconds ends with what it found.",
            "When one of several files read together is wrong, the others are still read."
          ]
        },
        {
          title: "Long chats and memory",
          points: [
            "Very large chats open, load earlier parts and can be searched.",
            "Memory finds related notes better across Korean and English and brings up fewer unrelated ones."
          ]
        },
        {
          title: "Screens",
          points: [
            "The message box is simpler, and workflows, schedules, notifications and keyboard use are tidied up.",
            "Buttons and fields share one set of sizes. Danger, caution, success and information show as an icon and a light background, with the words in the normal text colour.",
            "The sidebar names each place only once.",
            "The GitHub Light theme no longer uses brown.",
            "A text prepared for a new chat stays when you click elsewhere while the chat opens."
          ]
        },
        {
          title: "Marketplace and MCP",
          points: [
            "Items with an update come first and have an Updates tab.",
            "When an MCP server cannot start or isolation blocks it, Ave says why. Your isolation choice stays when a server is updated."
          ]
        },
        {
          title: "Web and network",
          points: [
            "Forms on a fetched web page are read too.",
            "A command keeps its output when one of its connections is refused."
          ]
        },
        {
          title: "The shell on Windows",
          points: [
            "When Git fails in the isolated PowerShell because `sh` cannot start, Ave says so.",
            "Listing subfolders (`Get-ChildItem -Recurse`) is judged as in Bash.",
            "More PowerShell commands get the same answer as in Bash.",
            "Git also works when a command starts in a subfolder of the project.",
            "Settings shows correctly whether extensions are isolated."
          ]
        },
        {
          title: "Text added to an answer keeps its origin",
          points: [
            "What a hook, an extension or an app card adds counts as content from there, and the approval rules apply accordingly.",
            "A sub-agent follows the same rules as the run that started it, also with nobody there."
          ]
        },
        {
          title: "Under the hood",
          points: [
            "Updated components, and less repeated work and memory use at start and during chats."
          ]
        }
      ]
    },
    {
      kind: "h3",
      text: "Known limits"
    },
    {
      kind: "list",
      items: [
        {
          title: "Git with a remote in the isolated PowerShell on Windows",
          points: [
            "`git push`, `git fetch` and `git pull` over SSH or with a repository in a folder fail there, also with a person present, because Git’s own helper programs do not start.",
            "Git cannot use a saved sign-in there either, so repositories that need one do not work. Fetching from a public HTTPS address works.",
            "Ave names the cause for a repository in a folder and when Git uses the SSH program that comes with it.",
            "Use Git Bash, or run the command without isolation."
          ]
        },
        {
          title: "Searching subfolders with PowerShell",
          points: [
            "With nobody there, such a search can be refused where `grep -r` in Bash runs."
          ]
        },
        {
          title: "Commits in a linked Git worktree on Windows",
          points: [
            "An isolated command cannot commit there when the main repository lies outside the folders Ave may write to."
          ]
        },
        {
          title: "Git Bash on Windows with nobody there",
          points: [
            "Its commands are refused, apart from a few simple reads and commands that a saved rule allows."
          ]
        },
        {
          title: "Git hooks that need `sh` on Windows",
          points: [
            "They do not run in the isolated PowerShell. Commit in such a project through the Bash tool.",
            "With nobody there, `git push` from a project whose pre-push hook needs `sh` is refused before Ave connects, with the reason."
          ]
        }
      ]
    },
    {
      kind: "h3",
      text: "For extension authors"
    },
    {
      kind: "list",
      items: [
        {
          title: "Mark tools that cannot be undone with `destructiveHint`",
          points: [
            "Your page now calls your own tools without a card, except those with `\"destructiveHint\": true` in `annotations`, which ask each time.",
            "Set `requires.minAppVersion` to `0.18.0` when you use it, because earlier versions refuse the manifest. It cannot be combined with `readOnlyHint: true`."
          ]
        },
        {
          title: "A worker that cannot start is refused before anyone is asked",
          points: [
            "For example, a request that sets a variable the host keeps, such as `PATH`, rejects with `worker-not-launchable`. A retry changes nothing."
          ]
        },
        {
          title: "The `prompt` of a suggestion card is sent when the person presses it",
          points: [
            "It used to be placed in the message box. The sentence on the card becomes the person’s message, so write one that can be sent as it is."
          ]
        }
      ]
    }
  ],
  "v0.17.3": [
    {
      kind: "h3",
      text: "A fix for the selected model provider"
    },
    {
      kind: "list",
      items: [
        {
          title: "Ave no longer switches to a provider you did not choose",
          points: [
            "When a model provider from the marketplace was removed, or Ave withheld it, OpenAI was selected without telling you.",
            "If you had stored an OpenAI API key and chosen an OpenAI model before, later messages, together with the earlier conversation, could go to OpenAI. Even without a new message, automatic memory capture could send parts of the earlier conversation to OpenAI.",
            "Now no other provider takes its place, and no message is sent until you choose one.",
            "After removing a provider, choose a model in Settings, Model."
          ]
        },
        {
          title: "Please check the selected model once",
          points: [
            "If you ever removed a marketplace provider, or saw the notice “Some marketplace content was withheld”, make sure the model shown under the chat is the one you chose.",
            "Ave cannot recognise a switch that has already happened, so the update leaves it as it is."
          ]
        },
        {
          title: "If document search fails, update the extension",
          points: ["Local Indexer installed before 0.16.0 can answer “Host request failed.” Update it in Marketplace; your indexed documents stay as they are."]
        },
        {
          title: "Deny rules also apply to commands run through `bash -c`",
          points: ["You do not need to change your rules."]
        }
      ]
    }
  ],
  "v0.17.2": [
    {
      kind: "h3",
      text: "Fixes for extensions and the marketplace"
    },
    {
      kind: "list",
      items: [
        {
          title: "Extension updates arrive again",
          points: [
            "After the official marketplace had changed, Ave could pause marketplace installs and stop finding updates for installed extensions, even after a restart.",
            "Ave recovers by itself once you have this version.",
            "An installation that still has a model provider or connection chosen before 0.15 can stay paused; a fix is planned for the next version.",
            "Right after an update, the title bar can still count updates that are already done. You do not need to do anything.",
            "On macOS and Linux, removing the only skill or agent installed from the marketplace can still pause marketplace installs from the next start, as in earlier versions. A fix is planned for the next version."
          ]
        },
        {
          title: "Local Indexer reads your folders on Windows",
          points: [
            "With the default settings, a folder you added was refused as not approved, and there was nowhere to approve it.",
            "Needs Local Indexer 0.8.7 or later."
          ]
        },
        {
          title: "Extension updates ask less often",
          points: [
            "A higher required Ave version that yours already meets is no longer a reason to ask again.",
            "It still asks when an extension wants new permissions."
          ]
        },
        {
          title: "Approval cards show which file an extension sends",
          points: [
            "The card shows the size, type and name instead of a long block of encoded text.",
            "The full content is still under Review details."
          ]
        }
      ]
    }
  ],
  "v0.17.1": [
    {
      kind: "h3",
      text: "Fixes for problems in 0.17.0"
    },
    {
      kind: "list",
      items: [
        {
          title: "Kimi Code and Grok Build subscription models answer again",
          points: [
            "Messages and answers with line breaks were refused, and turns failed after the model used a tool."
          ]
        },
        {
          title: "An update no longer locks your extension selection",
          points: [
            "When Ave started without being able to verify the selection, saving the settings in their new form could lock it for good.",
            "Ave now saves them at the next verified start or when you save yourself."
          ]
        },
        {
          title: "Fixed a freeze on Windows while another program reads the Ave window",
          points: [
            "If a program that uses screen reading features read the window at the moment Ave started one of its internal tools, the app could stop responding for good."
          ]
        },
        {
          title: "On Windows, Ave now tells you right away when a required component cannot load",
          points: [
            "Instead of staying on the start page or saying that the configuration cannot be trusted, it asks you to restart or reinstall, and closes."
          ]
        }
      ]
    }
  ],
  "v0.17.0": [
    {
      kind: "h3",
      text: "Before you update"
    },
    {
      kind: "list",
      items: [
        {
          title: "Ave now tidies memories by itself",
          points: [
            "When a memory is saved, a model decides whether to add it or to update or merge an existing one. Stale memories are retired while Ave is idle.",
            "This makes extra model calls, by default to your current chat model. Choose another one in Settings → Model → Memory management.",
            "Retired memories are kept in the memory panel and can be restored. Pinned memories are never retired. (#1088)"
          ]
        },
        {
          title: "Some older memories may no longer be used",
          points: [
            "Answers and memory search now use only notes that Ave can confirm it wrote. Older notes are admitted again once, automatically, when Ave's change history vouches for them. The rest are kept and listed in the memory panel as “Not used”.",
            "Notes saved before 4 November 2026, when the change history began, and automatically written overviews stay unused, and the app has no way to allow them yet. Ask Ave to remember what you still need.",
            "Ave does not save or delete memories in a turn that read outside content such as web, browser, MCP, extension or terminal results. Ask again in a new message if you want something remembered. (#1081)"
          ]
        },
        {
          title: "Browser work now runs as one script",
          points: [
            "Instead of calling a separate tool for every click or keystroke, the model chains actions in `browser_execute`. `browser_batch` is gone. Each action is still approved as before.",
            "On a device without a working sandbox, these scripts used to be refused. They now run without isolation in a separate process, and the result says so.",
            "A sub-agent limited to the old browser tool names loses browser access until you add `browser_execute`. (#1063)"
          ]
        },
        {
          title: "Direct Claude connections keep the prompt cache for an hour",
          points: [
            "This is meant to lower the cost of carrying on after a pause of 5 to 60 minutes. Writing the one-hour cache costs more, so a chat you return to after more than an hour can cost more than before.",
            "Set `chat.promptCacheExtendedTtl` to `false` in the settings file to go back to five minutes. Scheduled runs and sub-agents stay at five minutes. (#1092)"
          ]
        },
        {
          title: "With PII Redaction on, more kinds of runs are redacted",
          points: [
            "Schedules that wake an open chat, goals that revive a chat, sub-agent reports, `ave --exec` and routines are now redacted like a message you type. The setting is off by default.",
            "An e-mail address written in a routine's own prompt is redacted too, so check routines that send to an address. `ave --exec --output json` prints the number of redacted items to stderr. (#1168)"
          ]
        },
        {
          title: "On Windows, Ave asks for a restart when it cannot check its folder",
          points: [
            "If the helper that checks folder permissions at startup cannot run or answers wrongly, Ave stops there instead of asking for approval or falling back to a temporary folder. Reinstall Ave if a restart does not help. (#1030, #1033, #1036)"
          ]
        },
        {
          title: "Conversations may not work on a network that requires a proxy",
          points: [
            "Most models used with an API key, and subscription connections such as Claude and Codex, do not follow the system proxy or `HTTPS_PROXY` yet. On a network that reaches the internet only through a proxy, such as some company networks, conversations may not start.",
            "A fix is planned for the next update."
          ]
        },
        {
          title: "Answers through a Claude subscription start later",
          points: [
            "A message takes several seconds longer than with an API key. It took about 12 seconds on Windows and about 5 seconds on macOS before the answer started. An improvement is planned for the next update."
          ]
        },
        {
          title: "The first message to a brand-new Claude model may go without the effort level you chose",
          points: [
            "This affects only the first use after the update of a model that Ave's list does not know yet. Once Ave has read the model's details again, your level is used."
          ]
        }
      ]
    },
    {
      kind: "h3",
      text: "Fixes for problems in 0.16.0"
    },
    {
      kind: "list",
      items: [
        {
          title: "Conversations work again with an Anthropic API key",
          points: [
            "In 0.16.0, every conversation over an Anthropic API key failed with an error at the first message. (#1206)"
          ]
        },
        {
          title: "Large projects are writable again on macOS",
          points: [
            "Since 0.16.0, sandboxed commands could not write to a project with more than 16,384 files and folders, `node_modules` included, or with about 25 linked worktrees.",
            "Ave no longer walks the whole project before each command. One rule protects the project's own Git folder.",
            "Adding or removing a submodule or linked worktree now asks for approval on every system. (#1162)"
          ]
        },
        {
          title: "MCP servers that could not connect now do",
          points: [
            "Version 0.16.0 failed to connect to servers on the current protocol version and to some older ones. Both work now.",
            "Tool lists sent in several pages are read to the end instead of stopping after the first page, and tools of servers that don't declare them are shown. (#1155, #1159)"
          ]
        },
        {
          title: "Claude subscriptions work again with a current Claude Code",
          points: [
            "With Claude Code 2.1.339 to 2.1.357, conversations did not start, and on macOS signing in could show publisher or keychain errors. Signing in and talking now work, long answers are no longer cut off, and after a restart of Ave you can carry on without a manual check.",
            "On macOS, the sign-in is kept in your login keychain, separate from the sign-in of your own Claude Code. Sign out in Ave before you remove it.",
            "After a tool call, Ave could send a request that was not needed. This is fixed for Claude and Codex subscriptions. In 0.16.0 it may have used a little more of your plan or paid usage. (#1205, #1209, #1210, #1211, #1212)"
          ]
        },
        {
          title: "Pastes and waiting messages no longer get lost",
          points: [
            "Messages queued or added while an answer was running lost the text of a long paste, and so did a just-sent message that you edited and sent again. Both now keep it.",
            "Waiting messages no longer disappear after 30 minutes.",
            "An image cannot join a running answer and used to be dropped silently. The draft now stays, with a notice to send it after the response. (#1163)"
          ]
        },
        {
          title: "Finished browser downloads are saved",
          points: [
            "Now and then a download finished after you chose where to save it, but no file was saved. (#1181)"
          ]
        },
        {
          title: "Long isolated PowerShell commands run on Windows",
          points: [
            "In 0.16.0, an isolated PowerShell command longer than about 600 characters failed with an unclear error and left nothing in the chat. Commands of up to about 9,300 to 9,900 characters now run, depending on how deep the folder is.",
            "Longer ones are refused before the approval card, and the model is told to split the command or run a script file. (#1157)"
          ]
        },
        {
          title: "Continue, Edit and Retry keep the conversation when they never start",
          points: [
            "Pressing Stop early or a failed model connection could remove the end of a conversation or its quotes. Earlier content is now replaced only once the new answer really starts. (#1144)"
          ]
        },
        {
          title: "Switching to a smaller model keeps more of a long chat",
          points: [
            "Most older messages used to be left out of the summary. The model you switched from now writes it, once. The summary row shows how many messages were summarized and how many were left out.",
            "If you reopen the chat or restart Ave before the next message, the new model writes the summary as before. (#1150)"
          ]
        },
        {
          title: "Approving an extension's background work takes effect at once",
          points: [
            "The extension used to stay broken until you restarted Ave. It now restarts when you approve, and a notice points out extensions that still wait for your review. (#1084)"
          ]
        },
        {
          title: "Extensions are blocked less often after a stop or update",
          points: [
            "An extension that took more than 2 seconds to end was marked as failed and could not be started again until you restarted Ave. Ave now waits as long as ending it normally takes. This applies to extensions without their own stop handling. (#1180)"
          ]
        },
        {
          title: "Isolated PowerShell on Windows reads a file named by a variable in a Git repository",
          points: [
            "A simple read such as `$p = 'notes.txt'; Get-Content $p` was refused before the approval card in every ordinary Git repository. It now runs once you approve it. (#1187)"
          ]
        },
        {
          title: "Git no longer stops in isolated commands on Windows in some repositories",
          points: [
            "`git status` or `git commit` failed in a repository with per-worktree settings (`extensions.worktreeConfig`) turned on but no settings file. Using `git sparse-checkout` can leave a repository like that. (#1197)"
          ]
        },
        {
          title: "Extension options can be saved",
          points: [
            "In extensions with an empty URL option, such as Meeting and the local indexer, no option could be saved. That works now, and the extension keeps working afterwards without a restart of Ave.",
            "If a value is wrong, Ave names the option and the reason. (#1198, #1202)"
          ]
        },
        {
          title: "An extension that stops late no longer stays marked “Failed”",
          points: [
            "If an extension took more than 2 seconds to stop after you saved an option, it stayed marked “Failed”, and later option changes applied only after a restart of Ave. It now recovers by itself once its old process has ended. (#1204)"
          ]
        },
        {
          title: "Saving two extension options in a row keeps the first value",
          points: [
            "If you saved one option of an extension and then quickly another, the first went back to its old value without a message. The second save now waits for the first. (#1204)"
          ]
        },
        {
          title: "Windows system commands run, with readable output",
          points: [
            "Some system commands with slash options, such as `whoami /groups`, `ipconfig /all` and `tasklist /v`, were wrongly refused as paths outside the project.",
            "On Korean Windows, for example, Korean text printed by system commands no longer reaches the model garbled. (#1017, #1032)"
          ]
        },
        {
          title: "Copies of Claude Code and Codex no longer pile up",
          points: [
            "With a subscription connection, each start could leave another copy of 200 to 490 MB on disk. Ave now reuses one copy and removes old ones that are not in use. (#1062)"
          ]
        },
        {
          title: "The agent waits for a new page before reading it",
          points: [
            "Right after a click that opened another page, the agent could read a page that was still empty.",
            "Some errors that stopped scripts collecting or adding up values across several pages are fixed. (#1097, #1099)"
          ]
        },
        {
          title: "The find bar no longer covers the match",
          points: [
            "With conversations side by side or in a narrow window, a match could stay hidden behind the bar. Side by side, only the one you are using shows matches. (#1193)"
          ]
        },
        {
          title: "Display fixes",
          points: [
            "The browser guide card no longer covers the page. The preview of the agent's browser could stay on the old page after a navigation.",
            "A conversation expanded in the sidebar stays expanded when you open another view.",
            "An app's message sent during an answer shows as a card with the app's name instead of raw tags. Your reading position no longer shifts when you leave a chat and come back.",
            "An unfinished message edit and opened results stay as long as the chat view stays open.",
            "The side panel's blur over web pages and the border of the browser preview card are corrected. The window behind a dialog is now dimmed evenly. (#1079, #1093, #1094, #1101, #1140, #1177, #1178, #1189, #1207)"
          ]
        },
        {
          title: "Quitting right after launch no longer hangs on macOS",
          points: [
            "Pressing Cmd+Q just after starting Ave could open an error dialog that kept the app from closing. (#1035)"
          ]
        }
      ]
    },
    {
      kind: "h3",
      text: "New features"
    },
    {
      kind: "list",
      items: [
        {
          title: "Long messages fold, and long pastes become cards",
          points: [
            "A sent message shows up to five lines, with “Show all” for the rest. A paste over 500 characters stays a card that you can open.",
            "Copy and Find still cover the whole text, and the model receives the same content as before. (#1163)"
          ]
        },
        {
          title: "MCP servers show their real state and why they failed",
          points: [
            "“Connected” appears only after the server has really answered. A server that could not start stays in Settings with the reason, and a failed refresh keeps the tools you had.",
            "One server can offer up to 2,048 tools. Beyond that it is refused, with a message that names the limit.",
            "A remote server that drops silently can still look connected until the next request. (#1159)"
          ]
        },
        {
          title: "Choose isolation and access for each local MCP server",
          points: [
            "In Settings → MCP servers, turn isolation on or off per server and choose which sites a confined server may reach and which folders it may write to.",
            "Each server has its own home folder, so sign-ins and downloads survive a restart. A confined server cannot reach local or private addresses, such as a database on the same computer. (#1141, #1156)"
          ]
        },
        {
          title: "The merge conflict card on the work board lists the steps",
          points: [
            "When stage results conflict, the card shows how to resolve the conflict and when to retry. (#1198)"
          ]
        },
        {
          title: "New Claude models get effort levels and image input right away",
          points: [
            "For a model that Ave's list does not know yet, Ave uses the effort levels and image input that Anthropic states. (#1208)"
          ]
        },
        {
          title: "Better at finding the right memory",
          points: [
            "Ave finds memories despite different Korean particles or English word endings, and for short follow-up questions.",
            "Turn on “Recall memories by meaning” in Settings → Chat to also find memories that are worded differently. It is off by default and runs the model from Memory embeddings on your computer. (#1089)"
          ]
        }
      ]
    },
    {
      kind: "h3",
      text: "Speed and cost"
    },
    {
      kind: "list",
      items: [
        {
          title: "Search shows results sooner",
          points: [
            "Notes appear as soon as they are found, and conversations follow below. On Windows the panel could stay empty for about 6 seconds.",
            "Conversations can also be found while an answer is running. If a search cannot be answered, the panel says why. (#1191)"
          ]
        },
        {
          title: "Claude through OpenRouter costs less",
          points: [
            "Ave now caches the prompt instead of paying full price for the same text at every step. In one measured task of 7 requests with Claude Haiku 5.5, the cost fell from $0.0357 to $0.0098, about 73% less.",
            "Your saving depends on the task, and the first request of a chat costs about 25% more. (#1165)"
          ]
        },
        {
          title: "Isolated commands start sooner on Windows",
          points: [
            "On a Windows 11 PC, the median time from sending a message to seeing the answer fell from 6.0 to 3.7 seconds for a repeated command, and from 12.5 to 10.1 seconds for the first command after a start. (#1154)"
          ]
        },
        {
          title: "Installing and switching extensions is faster on Windows",
          points: [
            "On one PC, an install went from about 7 to about 4 seconds, and turning an extension worker on from about 2.3 to 1.1 seconds. (#1138)"
          ]
        },
        {
          title: "Reading files takes fewer requests",
          points: [
            "Ave reads more at once when the model has room. In a test with a 200,000-token model, a 1,500-line file took one read instead of 12.",
            "An unchanged file is not sent again, and independent reads and web fetches run at the same time. (#1070, #1074, #1083)"
          ]
        },
        {
          title: "Smoother with long chats and many of them",
          points: [
            "Finished answers are no longer redrawn while a new one streams, and the sidebar, usage view and file search read less again.",
            "In a test with 100 chats of 2,000 messages, refreshing the chat list went from 1.4 seconds to 0.01. (#1117, #1118, #1119, #1132, #1133)"
          ]
        }
      ]
    },
    {
      kind: "h3",
      text: "Permissions and security"
    },
    {
      kind: "list",
      items: [
        {
          title: "One more check right before commands and extensions start",
          points: [
            "If the shell or program changed while Ave was preparing it, or its location cannot be confirmed, it does not start. (#1016, #1026, #1029)"
          ]
        },
        {
          title: "A denied write outside the project is not asked again in the same turn",
          points: [
            "If the model repeats exactly the same request, Ave refuses it at once and tells the model not to retry. Another path or other content, or a new message from you, brings the card back.",
            "Some commands, such as running a script, may still ask again because Ave cannot recognise them as an outside write. (#1186)"
          ]
        },
        {
          title: "On Windows, an MCP server approved in Settings runs from any local path",
          points: [
            "This matches macOS and Linux. Programs that belong to Ave or to an extension still need their protected install location. (#1156)"
          ]
        },
        {
          title: "Extension approval dialogs say how programs really run",
          points: [
            "When you approve hooks and MCP servers, the dialog now states correctly whether they run isolated, run with your user permissions, or ask again before a start. How they run has not changed. (#1190)"
          ]
        },
        {
          title: "On Windows, isolated commands wait for the project's Git folder to be free",
          points: [
            "If another program is using the folder, the command does not start, and Ave asks you to close that program or try again. Git itself works as usual. (#1195)"
          ]
        },
        {
          title: "A stricter check for read-only commands",
          points: [
            "A shell command counts as read-only only after all of its options have been checked. (#1203)"
          ]
        },
        {
          title: "A stopped browser request is logged as cancelled",
          points: [
            "Pressing Stop while its approval card was open used to leave an “allow” in the permission log, although the navigation was cancelled. (#1085)"
          ]
        }
      ]
    },
    {
      kind: "h3",
      text: "For extension developers"
    },
    {
      kind: "list",
      items: [
        {
          title: "Declare native programs in the manifest and Ave installs them",
          points: [
            "List files and hashes per platform in `runtimeDependencies`. Ave downloads and verifies them, and checks them again right before a worker starts, on Windows, macOS and Linux. This needs `minAppVersion: \"0.17.0\"`.",
            "An update that changes a download host waits for the user's review. (#1109, #1122, #1124, #1125, #1131, #1136)"
          ]
        },
        {
          title: "Hand over worker files with `publishWorkerOutput`",
          points: [
            "A confined worker's finished file, up to 64 MiB, can be published from its state folder to the extension's `data/` folder.",
            "The host protocol stays at 5. Vendor the contract from the v0.17.0 tag and declare `minAppVersion: \"0.17.0\"` to use this method. (#1124)"
          ]
        },
        {
          title: "Approved background downloads can follow signed redirects",
          points: [
            "A download is no longer blocked when a declared host redirects to a signed address on another declared host, as GitHub release files do. This covers only requests without a body or credentials, and undeclared hosts are still refused. (#1084)"
          ]
        }
      ]
    }
  ],
  "v0.16.0": [
    {
      kind: "h3",
      text: "Before you update"
    },
    {
      kind: "list",
      items: [
        {
          title: "Windows shell isolation moves to MXC containers",
          points: [
            "The legacy sandbox runtime and account setup have been removed. When shell isolation is enabled, isolated shells use MXC once its startup check confirms it is ready. While the check is pending, wait and check the status in Settings → Permissions.",
            "The installer creates no sandbox accounts. Accounts, groups, network filters, registry entries, state files and access-control entries from older installations may remain after updating or uninstalling 0.16.0. App files and their permissions follow normal removal. (#816, #835, #839, #855, #943)"
          ]
        },
        {
          title: "Windows installers now build alongside the other desktop installers",
          points: [
            "The same release tag now builds the Windows, macOS and Linux installers. When you request extension isolation, Windows checks the current MXC runtime at each startup before running extensions. Ave ignores the previous release check file. (#963)"
          ]
        },
        {
          title: "Two permission settings have been removed",
          points: [
            "The old Windows shell local-network setting (`features.windowsShellLocalNetworkAccess`) is ignored and dropped on the next settings save. Proxied connections from Windows MXC shells go through Ave, and DNS uses the Windows host resolver. The startup check may be unable to confirm whether direct IP traffic is blocked. Blocking of inbound connections is also unverified.",
            "Host risk classification always applies to extension and MCP tool calls, and the old `features.hostClassifiesRisk` value is silently dropped. (#570, #614, #676, #734)"
          ]
        },
        {
          title: "Some saved approvals are requested again",
          points: [
            "The internal sandbox identifier changed from `asrt` to `os-sandbox`. Ave asks once more the next time it encounters a request whose approval was saved under the old identifier. (#855)"
          ]
        },
        {
          title: "Include enclosing repository is enabled by default",
          points: [
            enclosingRepository.en + " (#960)"
          ]
        },
        {
          title: "Allow writes is now part of Default",
          points: [
            "The three modes are Default, Auto review and Allow. When you send a message, Default can run isolated shell commands and make reversible project edits backed by checkpoints without an approval card. Explicit ask and deny rules and protected-operation checks still apply.",
            "Routine turns follow separate approval rules. Without a live approver, Default allows only verified read-only commands in isolated shells and requires a saved project grant for in-project edits. (#664, #675, #865, #873, #934)"
          ]
        },
        {
          title: "Background commands replace the isolated agent terminal",
          points: [
            "Run long isolated tasks as background commands in chat. Terminal tools act on the host terminal you bind to that conversation. Previous terminal network grants can still be viewed or revoked. (#823, #826)"
          ]
        },
        {
          title: "Keep home instructions in one AGENTS.md file",
          points: [
            "When the build changes, Ave refreshes its managed block in your home `AGENTS.md`. Automatic loading of `agents.custom.md` and the merge prompt have been removed. To keep instructions from the old file, copy them outside the managed block in your Ave home `AGENTS.md`. (#956)"
          ]
        },
        {
          title: "Existing fallback entries keep mid-conversation access",
          points: [
            "On the first settings load after upgrade, Ave enables Use mid-conversation for existing fallback entries. New entries start with it off. After the first model response or compaction summary is recorded, Ave can switch only to enabled entries and only where it can show a notice. (#907)"
          ]
        },
        {
          title: "Windows verifies existing MCP installations",
          points: [
            "Verified legacy MCP installations migrate once. Ave keeps installations or credentials it cannot verify for recovery and withholds them from use.",
            "If Marketplace shows a recovery entry for an unverifiable provider or messaging package, review it and choose reinstall or remove. (#782)"
          ]
        },
        {
          title: "Permission records are now in Diagnostics",
          points: [
            "The Settings Audit tab and the audit integrity chain have been removed. Ave records permission decisions in the app log. View recent entries in Settings → Diagnostics. (#754)"
          ]
        },
        {
          title: "Review existing hooks and models",
          points: [
            "User and project hooks require approval of their current definition. Project hooks also require project trust.",
            "When a complete provider listing confirms that a saved model is gone, Ave blocks requests to it. Select another model to continue. (#579, #709)"
          ]
        },
        {
          title: "Untitled conversations and task deletion behave differently",
          points: [
            "After upgrading, existing conversations without a saved title show a name based on their first remaining user message.",
            "When you delete a Work Board task, Ave attempts to clean up its stage conversations. Conversations owned by a live stage stay until the run ends. Ave retries unfinished cleanup at the next startup. (#911, #914)"
          ]
        },
        {
          title: "Host protocol stays at 5, with app version 0.16.0 required for new methods",
          points: [
            "Extensions that call newly added methods such as device-code authentication (`authDeviceCode/*`) should vendor the contract from the v0.16.0 tag and declare `hostProtocol: \"5\"` and `minAppVersion: \"0.16.0\"`. Tool handlers must be own function properties of the `handlers` object. An inherited prototype method is treated as a missing handler and its tool is disabled. (#578, #620)"
          ]
        }
      ]
    },
    {
      kind: "h3",
      text: "New features"
    },
    {
      kind: "list",
      items: [
        {
          title: "Guidance for first-time users",
          points: [
            "The welcome window helps you choose a connection. Getting Started tracks milestones such as your first reply.",
            "Short guides appear when you first open Terminal, Browser, Marketplace, Work Board or Memory, at most once each per launch. Turn them off or replay them in Getting Started.",
            "Approval help explains why Ave asks and what each option allows. Select ✦ in the title bar to see what’s new. (#967)"
          ]
        },
        {
          title: "Suggested follow-up replies",
          points: [
            "When an answer finishes, a separate request generates suggested replies shown as chips. Models without structured output show none. (#965)"
          ]
        },
        {
          title: "Run repeatable work from templates on the Work Board",
          points: [
            "Ask for a template in chat, then review each stage’s workspace, subagents, review criteria and approvals on the board. Schedule an approved version and set budgets and stop conditions for eligible unattended runs. You can request separate approval for intermediate results and retry failed stages. (#583, #588, #601, #653, #686, #687, #689, #707, #708, #719, #729, #732, #742, #762)"
          ]
        },
        {
          title: "Project home and chat bring related work together",
          points: [
            "See recent conversations, activity while you were away, upcoming events and routine health on project home. Scheduled results appear in their linked chat. Pages and terminals sit under their owning conversation in the sidebar, and the work panel follows the conversation. (#808, #819, #877, #881, #931, #935)"
          ]
        },
        {
          title: "Review work requests from a paired phone",
          points: [
            "Follow the Tailnet pairing steps to view shared work and approval cards for supported output and app-control requests. You can submit decisions while your paired device still has authority. (#724, #730, #736, #753, #809, #918)"
          ]
        },
        {
          title: "Explore memory and save lessons from completed work",
          points: [
            "Filter memories by kind and source, and explore related entries on the memory map. At the end of a task, Ave can apply a lesson you taught it to a skill and let you undo the save. (#566, #627, #726, #743, #827)"
          ]
        },
        {
          title: "See subscription usage and model connection status",
          points: [
            "For supported subscriptions, see usage, when it was measured and when limits reset. Ave warns you if you are using your allowance quickly. The model picker follows connection status, and request costs reflect the route that served the request. (#569, #711, #757)"
          ]
        },
        {
          title: "Use local Agent Plugins and connect to remote MCP servers",
          points: [
            "Set up skills and supported MCP servers from Agent Plugin packages. Remote MCP supports device-code sign-in and proof-bound credentials when configured, and verified skill resources require consent. Server tasks retain progress and results. (#572, #574, #578, #790, #795, #801, #817, #821, #825)"
          ]
        },
        {
          title: "Connect to Ave from the command line",
          points: [
            "On Windows and macOS, install the `ave` command from Settings. Use `ave guide` and `ave skills` for help. Connect an external agent through `ave mcp` and review risky changes on an approval card in the app. (#915, #917, #919, #922, #923, #925)"
          ]
        },
        {
          title: "Workspace layout and approval signals have been refreshed",
          points: [
            "Chat, the Work Board and the sidebar have updated spacing and contrast in light and dark themes. Recent chats and notification badges are easier to find, and a distinct signal marks cards that need your attention. (#585, #850, #857, #861, #864, #866, #868, #875, #876, #897, #902, #904)"
          ]
        },
        {
          title: "Faster browser automation with batched actions",
          points: [
            "Reduced navigation and input wait overhead, and added `browser_batch` to run multiple browser actions in order alongside guarded coordinate clicks and visual target markers.",
            "Every step in a batch passes the same permission checks and safety guards as a standalone call, stopping immediately on the first refusal or failure."
          ]
        },
        {
          title: "Higher browser snapshot and element interaction accuracy",
          points: [
            "Added isolated DOM snapshots with unified diffs, automatic reference self-healing, same-origin child frame and open Shadow DOM traversal, desktop mouse click modes and lightweight JPEG capture."
          ]
        },
        {
          title: "Find and combine browser actions in code",
          points: [
            "Use `browser_search` to find actions and arguments, then `browser_execute` to run a sequence with conditional logic in a separate process. Each action follows the same approval process as a standalone call. A host refusal stops the script."
          ]
        }
      ]
    },
    {
      kind: "h3",
      text: "Permissions and security"
    },
    {
      kind: "list",
      items: [
        {
          title: "See where a command will run and why it needs approval",
          points: [
            "Command blocks and approval cards show the execution route, working directory, exit status and approval reasons where applicable. The composer remains usable while an approval card is open when space permits. (#746, #806, #853, #858, #879, #932, #952)"
          ]
        },
        {
          title: "Isolation requests and host execution follow separate approval rules",
          points: [
            "Ave isolates shells with Seatbelt on macOS and bubblewrap on Linux. " + hostApproval.en,
            extensionApproval.en + " (#664, #668, #674, #675, #727, #738, #761, #764, #798, #805, #815, #830)"
          ]
        },
        {
          title: "Verified reads and site access need fewer repeated approvals",
          points: [
            "Verified in-project reads and eligible Git and PowerShell reads run without an approval card. Shell approvals can be scoped to a conversation. An agent-browser grant for a specific site can cover fetches to the exact same origin in the same attended conversation. The any-site grant applies only to the browser. (#865, #880, #884, #887, #930, #934, #952)"
          ]
        },
        {
          title: "Stronger protections for the home folder, downloads and extension views",
          points: [
            "Ave shows home-permission problems and how to repair them. Download destinations are checked again before files are moved, and MCP views can use only capabilities declared by their resource. App logs mask encoded credentials and personal home paths. (#567, #598, #608, #619, #639, #649, #650, #684, #780, #853, #858)"
          ]
        },
        {
          title: "Scoped script evaluation and read-only page fetch on allowed sites",
          points: [
            "In attended conversations, agent-opened tabs with an exact-origin `this-site` grant can run `browser_eval` and same-origin `GET`/`HEAD` `browser_fetch`.",
            "Neither tool is covered by `any-site` grants, popup tabs, or headless and unattended runs. Mutating HTTP methods and cross-origin redirects are rejected, and credential headers are stripped from results."
          ]
        }
      ]
    },
    {
      kind: "h3",
      text: "For extension developers"
    },
    {
      kind: "list",
      items: [
        {
          title: "The host manages device-code authentication",
          points: [
            "Opted-in extensions can use the host-managed device-code flow, including expiry and cancellation. Connections that require proof-bound authentication are refused if it is unsupported. (#578)"
          ]
        },
        {
          title: "Link local packages and extension builds during development",
          points: [
            "Load local Agent Plugins and skills and link built Ave extensions during development. Activation follows package changes and installation state. (#790, #799, #801, #803, #804, #817)"
          ]
        }
      ]
    },
    {
      kind: "h3",
      text: "Fixes"
    },
    {
      kind: "list",
      items: [
        { title: "Confined extensions can read approved folders on Windows", points: ["Approve a folder on a fixed drive in Extension settings to give the extension and its designated worker read access. Previously registered folders require approval. You can revoke access in settings."] },
        {
          title: "Retry a confined extension that failed to start",
          points: [
            "Ave verifies that the previous process and its isolation resources were released before starting a replacement. If startup then fails, select Retry start in extension settings. If Ave cannot verify termination, restart Ave."
          ]
        },
        {
          title: "The managed Python worker runs in a container on Windows",
          points: [
            "Ave uses the verified base interpreter and refuses to start the worker if verification fails. It also runs when the Ave home is on another fixed drive. (#975)",
            "Managed Python workers can start asyncio inside Windows containers. Startup failures now include redacted diagnostics and any available exit status."
          ]
        },
        {
          title: "Approval card Help no longer opens repeatedly",
          points: [
            "When Help opens automatically, the card scrolls to show why approval is needed. Once the reason has been shown, Help stays closed by default on later cards in the same profile. If a later layout change would hide the command, the card undoes the scroll Help made. (#974)"
          ]
        },
        {
          title: "The browser guide no longer covers Browser Tools",
          points: [
            "The browser guide card sits below the Browser Tools area, inside the browser pane. When space runs out it becomes a compact strip at the bottom of the pane, and Next, Close and Esc keep working. (#978)"
          ]
        },
        {
          title: "Windows first launch is faster",
          points: [
            "Ave opens the first window sooner because it no longer starts a new helper for every path check. Failed verification still blocks execution. (#968)"
          ]
        },
        {
          title: "Browser work resumes from a fresh view after you hand it back",
          points: [
            "After you take over a tab and hand it back, the agent checks the page again before it continues. A waiting action is not replayed. (#966)"
          ]
        },
        {
          title: "Tour and site-access wording match what the app does",
          points: [
            "The tour follows your own shortcut bindings, and the site card explains the scope the middle button actually saves. (#962)"
          ]
        },
        {
          title: "Browser tabs and captures stay with the right chat",
          points: [
            "Parked pages remain available, and pages opened by the agent do not move your view away from the current tab. Captures go to the corresponding chat, and downloads use checked destinations. (#568, #598, #713, #744, #933, #935)"
          ]
        },
        {
          title: "Chat queues, cancellation and deletion behave reliably",
          points: [
            "Queued messages stay visible until they can be sent. Cancelled responses stop streaming, and starting a new chat during a turn or deleting an open chat no longer restores stale state. (#872, #894, #901, #903, #921)"
          ]
        },
        {
          title: "Windows commands and project browsing are more reliable",
          points: [
            "PowerShell output uses UTF-8, and terminal panes can open Windows PowerShell when PowerShell 7 is absent. Git handles linked worktrees and non-repository folders correctly, and listings and searches are faster in large projects. (#858, #871, #884, #926, #941, #951, #954)"
          ]
        },
        {
          title: "Each stage gets its own workspace and explains why it stops",
          points: [
            "The selected project is the source. Each stage runs in its own prepared workspace, a Git worktree or a folder seeded with declared inputs. Eligible ignored inputs are opt-in for Git worktrees. Ave also handles Git LFS operations. Blocked routines and stages report why they stopped and let you find the relevant card. (#740, #874, #878, #888, #889, #890, #891, #893, #910, #914)"
          ]
        },
        {
          title: "Installation, settings and document handling fixes",
          points: [
            "Marketplace first sync and Windows package selection have been fixed. Settings controls and focus work more reliably, as does editing workbooks on Windows. The Linux document engine is available when its required filter has been verified. (#594, #697, #782, #829, #856, #869, #911, #944)"
          ]
        }
      ]
    }
  ],
  "v0.15.0": [
    {
      kind: "h3",
      text: "Before you update"
    },
    {
      kind: "list",
      items: [
        {
          title: "0.15.0 is the first host protocol 5 release",
          points: [
            "Released hosts move directly from protocol 3 to 5; protocol 4 was never released. Protocol-3 extensions cannot run, so update them to protocol 5. Marketplace extensions are being republished with this release.",
            "For your own extensions, re-vendor the contract from the v0.15.0 tag and republish with `hostProtocol: \"5\"` and `minAppVersion: \"0.15.0\"`. (#378, #445, #450)"
          ]
        },
        {
          title: "You may need to choose a model again after upgrading",
          points: [
            "A one-time migration clears saved built-in provider and marketplace preset models, including fallback entries, when they match the previously auto-filled default. If the active route is affected, it becomes not configured and generation stops until you choose a model again.",
            "Open Settings → Model, select the model for the provider you want to use, and check model selections under Failover (Fallback Chain). Marketplace preset cleanup can happen later, once the installed preset is known. Different model values and selections made after the migration are retained."
          ]
        },
        {
          title: "One responsive workspace replaces app modes",
          points: [
            "The old app-mode setting is removed during the upgrade; other settings are retained. (#255)"
          ]
        },
        {
          title: "Shell sandboxing and extension confinement have separate settings",
          points: [
            "Shell sandboxing covers commands and the workspace terminal. Extension confinement covers workers, processes, hooks and MCP stdio servers.",
            "An enabled old setting migrates to both settings enabled; a disabled one leaves both disabled. Scripts that used `AVE_SANDBOX_ENABLED=1` to confine extensions must also set `AVE_PLUGIN_WORKER_CONFINEMENT=1`. (#14)"
          ]
        },
        {
          title: "Windows shell local-network access defaults to OFF",
          points: [
            "Find it in Settings → Permissions. When off, each command uses the approved-host route. When on, supported PCs can run shells in containers, but commands can accept connections from the local network and loopback.",
            "Changes apply to the next command without restarting. Extension confinement retains its separate network policy. (#560)"
          ]
        },
        {
          title: "Uninstalling on Windows keeps your data",
          points: [
            "Chats, settings, memories, credentials and extension data survive interactive and silent uninstall, as well as updates. There is no data-deletion question; reinstalling can reuse the retained data. (#552, #556)"
          ]
        },
        {
          title: "Korean UI and color schemes are built in",
          points: [
            "The marketplace Korean language pack is withdrawn. Theme packages are replaced by built-in color schemes.",
            "Existing appearance settings migrate to the new schemes. Language and UI fonts are retained; code and terminal fonts start from the defaults. (#449, #483)"
          ]
        }
      ]
    },
    {
      kind: "h3",
      text: "New features"
    },
    {
      kind: "list",
      items: [
        {
          title: "The workspace adapts to the window width",
          points: [
            "Narrow windows show the focused tile and hide split, close, maximize and new-tile controls. Hidden conversations keep running; widening the window restores the layout.",
            "The sidebar remembers expanded, icons-only or hidden state. The sidebar and work panel can overlay the content without resizing the OS window. (#255)"
          ]
        },
        {
          title: "Conversations, terminals and pages share the project tree",
          points: [
            "Delegated conversations appear beneath their parents. Preview items or open folders to browse files, with syntax colors, line numbers and file information for code.",
            "Project removal shows which work will stop and can be undone. (#311, #413, #424, #425, #427, #432, #544)"
          ]
        },
        {
          title: "Each browser or terminal panel can keep its own conversation",
          points: [
            "Panel conversations and selections are restored. When you take over the browser, the agent waits until you explicitly resume it. File uploads and drag gestures are supported. (#23, #61, #78, #157)"
          ]
        },
        {
          title: "Preview documents and tables inside the app",
          points: [
            "Read-only previews cover CSV, TSV, XLSX, XLS and ODS tables, PDFs, presentations and document outlines.",
            "An optional document engine, installed during onboarding or from document settings, adds page conversion and formula recalculation. Watch the agent work in documents, browsers and terminals as it happens. (#199, #224, #254, #278, #284, #285, #288)"
          ]
        },
        {
          title: "Follow and steer work from the work board",
          points: [
            "See stages, elapsed time and descriptions; send further instructions or stop running work; jump to the related conversation or tool approval. The board no longer limits the number of items. (#393, #394, #396, #398, #412)"
          ]
        },
        {
          title: "Project attention requests gather in one place",
          points: [
            "Handle proposals, plan approvals and failed routines together, with outstanding requests shown in the title bar. The notification center keeps history and withdraws approvals already handled. (#402, #403, #408, #421, #426, #491, #528, #529)"
          ]
        },
        {
          title: "Manage schedules in day, week and month views",
          points: [
            "Edit or pause project schedules and display them on the work board. Manage the next run of a conversation-linked schedule and see run time and token usage. (#406, #417, #419, #422, #429, #434)"
          ]
        },
        {
          title: "See where memories came from and how they were used",
          points: [
            "Review sources, changes and use in answers. Edit a memory or undo its save from the result. The default project's memories are separate from global memories. (#395, #397, #399, #400, #410, #414, #416, #435)"
          ]
        },
        {
          title: "Review file changes by hunk and rewind conversations",
          points: [
            "Review or undo the last turn's changes, or restore files when rewinding the conversation. Running work and completed tool results are saved continuously for recovery after an unexpected exit. (#47, #171, #259)"
          ]
        },
        {
          title: "Choose queue order and a separate compaction model",
          points: [
            "Reorder waiting messages, control running commands and choose a model for compaction. Provider settings are built in; installed subscription CLIs can be discovered and connected, with the actual model and billing route shown.",
            "Sign in to remote MCP servers from Settings. (#49, #122, #156, #231, #257, #265, #280)"
          ]
        },
        {
          title: "Capture web pages into conversations",
          points: [
            "Capture an element, a selected area or the full content. Preview hidden agent tabs or watch them in a small floating window. (#364, #476, #537, #538)"
          ]
        },
        {
          title: "Customize colors, fonts, shortcuts and notification sounds",
          points: [
            "Adjust glass tint and chat, code and terminal fonts, remap shortcuts, and choose accessibility sounds for completion, interruption and approval requests. (#449, #473, #518, #522, #523, #526, #555)"
          ]
        }
      ]
    },
    {
      kind: "h3",
      text: "Permissions and security"
    },
    {
      kind: "list",
      items: [
        {
          title: "Consistent approval choices and remembered scopes",
          points: [
            "Choose a permission reviewer model. Allow writes and `auto` modes admit recoverable project file changes without repeated approval, while file and executable identity checks and sensitive control-file protection remain in force. (#184, #217, #223, #261, #312, #315)"
          ]
        },
        {
          title: "Stronger shell, network and protected-path checks",
          points: [
            "Command aliases, path aliases and links cannot bypass checks. Home content whose trust cannot be established must be approved or removed in Settings. Permission-rule and audit-record ordering is corrected. (#387, #442, #443, #444, #487, #489, #490, #492)"
          ]
        },
        {
          title: "Stronger Windows process teardown and permission revocation",
          points: [
            "Extension, worker, hook and MCP server resources are not reused before process exit is confirmed. Failed permission revocation blocks the affected session. (#345, #351, #368, #371, #376, #379, #505, #517)"
          ]
        },
        {
          title: "Browser approvals stay bound to the requesting conversation, site and action",
          points: [
            "Agent control is withdrawn when you interact or the connection ends; project removal cancels pending work. Browser and terminal file-upload consent is also strengthened. (#262, #277, #458, #486, #530, #534, #542, #543)"
          ]
        }
      ]
    },
    {
      kind: "h3",
      text: "For extension developers"
    },
    {
      kind: "list",
      items: [
        {
          title: "Loopback OAuth requires host-issued state and PKCE S256",
          points: [
            "Send the single-use `state` returned by `authRedirect.open()` unchanged. Missing or altered state and replays are rejected. Migrate to the protocol-5 contract with `minAppVersion: \"0.15.0\"`."
          ]
        },
        {
          title: "Delegated workers communicate over standard streams instead of sockets",
          points: [
            "Each worker declares `output-only-v1` or `stdio-control-v1`; control-mode stdout is reserved for JSON-RPC frames. `udsArgName` and `socketPath` are removed.",
            "Ask the plugin to perform network work through `hostFetch`, and request a private worker state directory with `stateDirectory: true`. Pending calls end with the worker's termination reason and are not replayed. (#378)"
          ]
        },
        {
          title: "Extension UI uses MCP App resources",
          points: [
            "The old dedicated UI bridge, unused HostApi members and cross-extension event grants are removed. Re-vendor public types and the manifest, protocol and worker schemas from v0.15.0; changing only the version declarations is insufficient.",
            "Copy the new contract from the repository tag instead of a signed contract bundle. (#445, #450)"
          ]
        }
      ]
    },
    {
      kind: "h3",
      text: "Fixes"
    },
    {
      kind: "list",
      items: [
        {
          title: "Separate compaction models work with subscription connections",
          points: [
            "Compaction cancellation, credential scope and login and connection status displays are corrected. (#367, #392, #554)"
          ]
        },
        {
          title: "Conversation, tab and window restoration is steadier",
          points: [
            "Conversation ordering, titles, hidden-tile selection, terminal and web tabs, main-window changes and side-chat links are corrected. The opening screen uses the saved language. (#282, #307, #309, #354, #356, #357, #372, #377, #405, #496, #527)"
          ]
        },
        {
          title: "Browser input, capture and file previews are corrected",
          points: [
            "Address input, clicks and capture have fewer focus races; table quoting and calendar month boundaries are corrected. Browser reads avoid unnecessary waits, and file search continues past unreadable subfolders. (#222, #341, #415, #478, #537, #538, #541, #559)"
          ]
        },
        {
          title: "Terminal commands show warnings for files the agent changed",
          points: [
            "Changed-file warnings appear beside command output, and user input is distinguished from agent input. Windows terminals prefer an installed PowerShell 7. (#302, #306, #308, #314)"
          ]
        },
        {
          title: "Windows installation, startup and removal are steadier",
          points: [
            "App-exit checks, installer residue, terminal cleanup and sandbox preparation races are corrected. Packaging no longer requires the absent `dxil.dll` runtime file. (#352, #353, #551, #553, #556)"
          ]
        }
      ]
    }
  ],
  "v0.14.0": [{ kind: "list", items: [
    {
      title: "Ave’s website and distribution addresses",
      points: ["The website is `ave.agent-connector.ai`; downloads and updates come from `downloads.agent-connector.ai`."],
    },
    {
      title: "Ave’s identifiers and paths",
      points: ["App ID `ai.agent-connector.ave`, data folder `~/.ave`, environment variables `AVE_*`, link scheme `ave://`."],
    },
    {
      title: "Extension authors move to host protocol 3",
      points: [
        "Protocol 3 uses the `ave/*` wire and is the only protocol Ave supports.",
        "Re-vendor the contract (`contract/`) from the app’s release tag, declare `requires.hostProtocol: \"3\"` and `requires.minAppVersion: \"0.14.0\"` in the manifest, and publish again.",
        "Extensions built for protocol 2 are rejected before they start.",
        "This version’s protocol schema is published as `schemas/plugin-host-protocol/3/v0.14.0/protocol.schema.json`.",
      ],
    },
    {
      title: "A signed contract bundle to download and verify",
      points: [
        "Each release publishes, at `https://downloads.agent-connector.ai/contract/v0.14.0/`, the plugin contract source, the manifest schema, the protocol 3 schema, the marketplace checker and the agent-plugin component extractor, with `bundle.json`, `SHA256SUMS` and its Sigstore signature.",
        "The release workflow makes the signature, so extension authors and marketplaces can check manifests and the protocol with this bundle, without Ave’s source.",
        "A tag’s files never change once published. (#113)",
      ],
    },
    {
      title: "Plugin contract identifiers moved to the Ave domain",
      points: [
        "Ave-specific `plugin.json` fields live under `extensions[\"ai.agent-connector.ave\"]`; a package’s prompt, agent, hook and routine files go in an `ai.agent-connector.ave/` folder.",
        "A skill package’s `$schema` is `https://ave.agent-connector.ai/schemas/skill/1/skill.schema.json`; the manifest and marketplace schemas are published under `https://ave.agent-connector.ai/schemas/plugin/3/` and `https://ave.agent-connector.ai/schemas/marketplace/2/`.",
        "The earlier address (`sdk.former-site.invalid`) is not recognised.",
      ],
    },
    {
      title: "Every extension runs in its own process",
      points: [
        "The same for every install path: marketplace, custom source, folder or direct install.",
        "With the OS sandbox on, an extension that reached the network without `hostFetch` is blocked; one that used home-relative paths or internal app APIs fails on those calls and needs an updated version.",
        "Diagnostics show each extension’s process and isolation state.",
      ],
    },
    {
      title: "On Windows, extension work runs inside the sandbox when it is on",
      points: [
        "Extension child processes, workers, hooks and MCP servers run inside the Windows sandbox.",
        "Windows does not isolate extensions from one another, and the app says so.",
        "Extensions that start their own executable through a `process` entry still do not run on Windows.",
      ],
    },
    {
      title: "Model facts come from the bundled model catalog",
      points: [
        "Context window, image input and tool support come from the catalog and what the provider reports, instead of a hand-kept table.",
        "Some models may show a different context size and compact at a different point.",
      ],
    },
    {
      title: "Skills load when needed",
      points: ["The prompt carries only each skill’s name and description; when the agent uses a skill, `skill_load` reads its body and shows it in the conversation as a tool result. (#83)"],
    },
    {
      title: "The agent’s file and shell tools changed",
      points: [
        "A file must be read before it is edited, and a file that changed after it was read must be read again.",
        "Paths that `apply_patch` changes go through permission review.",
        "Reading a long file returns what fits and where to continue.",
        "A `cd` in the shell carries over to the next command in the same conversation, and a running command’s output appears in its tool card as it arrives.",
        "Background processes a sub-agent started end when that sub-agent ends. (#72)",
      ],
    },
    {
      title: "Search, web and memory tools are built in",
      points: [
        "File search runs on ripgrep.",
        "`web_fetch` returns a page as Markdown and marks its content as untrusted data for the model.",
        "`memory_search`, `memory_read` and `memory_delete` let the agent find and read what it remembers, and withdraw a memory it proposed by mistake.",
        "Images returned by MCP tools reach the model as images, not base64 text. (#72)",
      ],
    },
    {
      title: "Project instructions and command files",
      points: [
        "From the repository root down to the project folder, each folder’s `AGENTS.md` (or `CLAUDE.md` when that is missing or empty) is read as instructions.",
        "Markdown files in `<project>/.ave/commands` and `<Ave home>/commands` become `/<name>` commands; a built-in command wins a name clash.",
        "`/model` changes the model for this conversation only, or returns it to `default`. (#72)",
      ],
    },
    {
      title: "Repeated prompt prefixes are read from cache",
      points: [
        "The time, environment and memory notes that changed every turn moved out of the system prompt, and Anthropic requests carry cache breakpoints.",
        "OpenAI and Azure Foundry receive the session ID as the cache key.",
        "Compaction summaries stay in the conversation, and `/compact <focus>` says what the summary should keep.",
        "Earlier conversations move to the new format when they are opened. (#72)",
      ],
    },
    {
      title: "Suggestion cards gather in a Suggestions conversation",
      points: [
        "Suggestions from extensions, alerts and routines no longer break into the open conversation.",
        "A card can continue in a new conversation; the Suggestions conversation cannot be archived, and comes back empty if deleted.",
        "Onboarding suggestions still show inside the conversation. (#57)",
      ],
    },
    {
      title: "Chat input and the conversation view",
      points: [
        "Pasted text up to 500 characters goes into the composer as is; longer text becomes a chip that opens to the original (the first 32K characters shown, all of it sent).",
        "Code blocks show their language and a copy button.",
        "Up and Down recall earlier input, and each conversation keeps its draft.",
        "Attach files by dropping them or with `@file`; Enter does not send while Korean input is still composing.",
        "Long conversations no longer rescan the whole history every turn. (#70, #82)",
      ],
    },
    {
      title: "The workspace terminal shows command blocks",
      points: [
        "Each command’s location, exit code, duration and output form one block, which can be attached to the chat.",
        "The agent reads terminal output in the same window with `terminal_read`, as untrusted data.",
        "On macOS a sandboxed terminal shell controls only its own terminal device, so commands are not echoed twice, job control such as Ctrl-Z and `fg` works, and other terminal windows are out of reach. (#59, #106)",
      ],
    },
    {
      title: "Side-panel browser and multiple windows",
      points: [
        "Downloads in the side-panel browser go through the system save dialog and are never saved or opened automatically; full screen is not allowed.",
        "Several main windows can be open; approvals and questions appear in the window that asked, and answering in one closes the copies in the others. (#60)",
      ],
    },
    {
      title: "Terminal and web panels in the main area",
      points: [
        "Open terminal and web panels in the main area beside the chat, and move them between the side panel and the main area without reloading.",
        "Split the main area into up to four panels; move panels by dragging the header or with keyboard commands, maximise them, or reopen a closed one.",
        "The first window’s panel layout comes back on the next launch: terminals reopen in their last folder with a new shell, pages at their last address.",
        "The side chat works on the terminal or page last brought into view.",
        "A shell’s notification sequence (OSC 9, OSC 777) marks that terminal as asking for attention, and Cmd/Ctrl+Shift+U goes to it; inside a terminal, `AVE_TERMINAL_ID` names its own tab. (#104)",
      ],
    },
    {
      title: "The agent works browser pages directly",
      points: [
        "In the conversation’s window, the agent reads side-panel and main-area web pages (`browser_snapshot`, `browser_screenshot`) and clicks, types, presses keys, navigates, and opens and closes tabs.",
        "Page content reaches it as untrusted data, and it never types into password, payment card or verification code fields.",
        "Actions that change a page ask on an approval card, and a tab you opened asks per site even to read it; approvals last until Ave restarts, per site or within the tabs the agent opened, and page-changing actions in a tab you opened ask every time.",
        "Tabs and panels the agent opened carry a marker and a stop button; clicking or typing in the page yourself stops pending actions, and navigating with the address bar, back, forward or reload ends the agent’s control.",
        "Routines and headless runs do not use the browser tools. (#102, #114)",
      ],
    },
    {
      title: "Remote connections are steadier",
      points: [
        "Remote A2A shows the other agent’s answer and follows the task to the end.",
        "The app starts and reports status even when an enabled gateway is not ready; a gateway that failed to start shows as failed rather than off, and one whose settings changed shows as waiting for a restart.",
        "Telegram confirms the connection to the phone that used the pairing code, reconnects after wake or network recovery, and keeps to rate-limit waits.",
        "Tailnet errors show on collapsed rows too, and `--serve` keeps running when Tailnet does not start. (#86)",
      ],
    },
    {
      title: "Permission checks changed",
      points: [
        "Shell commands that send file contents over the network (`curl` uploads, remote `scp` or `rsync`, `nc` and the like) count as high risk and always ask, in every mode.",
        "A damaged permission rules file blocks instead of being ignored.",
        "Approvals are remembered per scope rather than per exact call: `web_fetch` per `scheme://host:port` for public addresses, and only the exact URL for private-network addresses.",
        "When the arguments change within the same scope, the call is reviewed again and goes through without asking only when its risk is not higher. (#88)",
      ],
    },
    {
      title: "Cost chip and audit statistics fixed",
      points: [
        "The cost chip of a model without price information says “pricing unknown” instead of “TBD”.",
        "The Audit tab in Settings counts permission records by decision, such as allowed or denied, and its top types no longer show `undefined`. (#106)",
      ],
    },
  ] }],
};

export interface EnRelease {
  blocks: (
    | { kind: "h3"; text: Inline[] }
    | { kind: "list"; items: { title: Inline[]; points: Inline[][] }[] }
  )[];
}

/** The English notes for one release; fails the build if they are missing or out of step with CHANGELOG.md. */
export function englishRelease(r: Release): EnRelease {
  const blocks = EN[r.name];
  if (!blocks) throw new Error(`lib/changelog-en.ts has no English notes for ${r.name}`);
  if (blocks.length !== r.blocks.length) {
    throw new Error(`lib/changelog-en.ts: ${r.name} has ${blocks.length} blocks, CHANGELOG.md has ${r.blocks.length}`);
  }
  return { blocks: blocks.map((block, index) => {
    const source = r.blocks[index]!;
    if (block.kind === "h3" && source.kind === "h3") {
      return { kind: "h3", text: inline(block.text) };
    }
    if (block.kind === "list" && source.kind === "list") {
      if (block.items.length !== source.items.length) {
        throw new Error(`lib/changelog-en.ts: ${r.name} block ${index + 1} has ${block.items.length} items, CHANGELOG.md has ${source.items.length}`);
      }
      return {
        kind: "list",
        items: block.items.map((it) => ({ title: inline(it.title), points: it.points.map((p) => inline(p)) })),
      };
    }
    throw new Error(`lib/changelog-en.ts: ${r.name} block ${index + 1} is ${block.kind}, CHANGELOG.md has ${source.kind}`);
  }) };
}

/** Releases with English notes that CHANGELOG.md does not list: a stale entry here. */
export function staleEnglishNotes(names: string[]): string[] {
  return Object.keys(EN).filter((n) => !names.includes(n));
}
