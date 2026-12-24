# kinfold

## 0.6.4

### Added

- 7a2c595: Every npm package and GitHub release now includes Kinfold's `LICENSE` and `NOTICE`. The platform packages and the release also carry `THIRD_PARTY_NOTICES.md`, the licenses of what is compiled into the program. Earlier packages had no license text.
  - The notices offer the source of the LGPL libraries inside the program and say how to rebuild Kinfold with changed ones.

### Fixed

- 7a2c595: `kinfold --help` no longer lists only four agents for `--hosts`. The package descriptions and release notes now say 22 agents.

## 0.6.3

### Breaking Changes

- 5c78c37: BREAKING: Patch releases no longer install themselves on a Mac with locked keychain items. `kinfold status`, the dashboard and the session notice tell you to run `kinfold update` in a terminal.
- 5c78c37: BREAKING: On macOS, `kinfold key show-recovery`, `key recover`, `encrypt`, `decrypt` and `rekey` ask for Touch ID or your password before they show or change the key. They refuse to run over ssh.

### Added

- bf76f3d: Pick a free summary model in `kinfold install`. The model list now starts with a Free group, "Local model (Ollama)" and "OpenRouter free model", above "Your plans and keys". Before, every choice needed a paid plan or key.
  - Local keeps session text on your machine. The row says how many models you have installed, or that Kinfold found no Ollama or no chat models.
  - Picking Local lists your models with their sizes and suggests a 7B one when you have it, since smaller models often return summaries Kinfold cannot use.
  - OpenRouter free sends session text to OpenRouter, and free models may log it; the list says so next to the choice. It shows the current `:free` models and asks for your OpenRouter key only when none is stored.
  - The plain prompt and the `--observer` flag accept `local:<model>` and `openrouter-free:<id>`, for example `--observer claude-code=local:qwen2.5:7b`.
  - The dashboard's Agents and summaries section has the same Free group, and `kinfold status` names the choice for each agent.
  - Your agents keep their current models unless you pick one of these. `--yes` never does.
- f6fcf15: Choose what an agent does when its model is out of usage. `kinfold install` offers "Waits for the reset", a local model, an OpenRouter free model or another model, and that fallback writes summaries until the main model's limit resets.
  - No agent gets a fallback unless you pick one, and `--yes` alone never adds one. Install skips the question for an agent that is off or whose main model runs on this machine.
  - A login, key or timeout problem does not start the fallback. Kinfold saves an event's last try for the main model.
  - The fallback has to use a different service from the main model. A hosted fallback receives your session text.
  - Set it without the question: `--observer-fallback <host>=<provider>:<model>|local:<model>|openrouter-free:<id>|none` and `--observer-fallback-endpoint <url>`, for example `--observer-fallback claude-code=local:qwen2.5:7b`.
  - The dashboard's Agents and summaries section has a "When this model is out of usage" choice with a button to test the fallback. It hides the choice for an agent that is off, and for one whose main model runs on this machine until it has a fallback.
  - `kinfold status` names each agent's fallback. While summaries go to it, an "observer fallback in use" line gives the next time Kinfold tries the main model.
- 42721e6: Choose how often each agent writes memories: Default, Save or Off. `kinfold install` asks `Summaries for <Agent>:` for each agent, where it used to offer only on or off.
  - Default writes memories after every turn and makes about one model call a minute while you work.
  - Save writes one summary when the session ends, which makes the fewest calls. Memories arrive after the session ends; for OpenCode that is about 30 minutes after you stop, because OpenCode sends no end-of-session signal. Kinfold summarizes a long session in batches of 50 events until nothing is left.
  - Off captures sessions without summaries and makes no model calls. It keeps the saved provider and model, so switching back restores them.
  - `--observer-mode <host>=default|save|off` sets the mode for one agent. `--observer <host>=off` still works and means Off. With `--yes` and no flag, an agent keeps its saved mode, and a new agent gets Default.
  - The dashboard's Agents and summaries section has the same toggle and shows the mode on each closed card. `kinfold status` prints "save mode" next to an agent set to Save.
- 5c78c37: On macOS, only the installed Kinfold program can read your database key, HMAC keys and provider keys without a password. Before, any program running as you could print them with `security find-generic-password -w`; now macOS asks for your login password first.
  - `kinfold install` and `kinfold update` move your existing keychain items for you, and `kinfold status` shows how many are locked.
  - Restart any agent session that was open during this update. Until then its memory search finds nothing, and macOS may show a keychain dialog for `security`; click Deny. `kinfold install` says so when it moves your items, and each agent shows it once at the start of its next session.
  - Deny a Kinfold keychain dialog that appears at any time other than a `kinfold update`. `kinfold status` warns when the program changed outside `kinfold update`.

### Changed

- 5c78c37: On macOS, `kinfold update` asks for your password once for each keychain item before it changes anything; choose Always Allow. Cancel any of them and your installed version stays as it was. macOS treats each release as a new program, so each update asks again.
- 5c78c37: On macOS, other programs can no longer inject code into Kinfold with `DYLD_INSERT_LIBRARIES`: release programs run with the hardened runtime. Kinfold also refuses a database library in `~/.kinfold/lib` that does not match the one it shipped with.
- d562a8e: This release updates the packages Kinfold bundles in the command line, the dashboard and the runtime for the local search model. Your search results stay the same, and Kinfold does not index anything again.

### Fixed

- d3cd7e6: The claude-cli observer keeps your summaries when your Claude plan runs out of usage. It reports a usage limit, holds the events without using up their tries, and picks them up once the limit resets.
  - Claude Code 2.1.341 says "You've hit your weekly limit · resets 3pm" and marks the run with a 429. Kinfold read that as a broken `claude` command: `kinfold status` and the dashboard said "exit_nonzero ... check `claude` works in a terminal".
  - Each failed try counted against the 3 tries a batch gets, so sessions lost their summaries while the limit lasted.
- f6fcf15: API observers that answer 429 or 402 now count as out of usage, so Kinfold keeps their events and summarizes them later. Before, it gave up on the events after 3 failed tries.
- f6fcf15: Saving an agent's dashboard settings no longer writes old values back. Changing the mode from a page you left open keeps a model you set elsewhere.
- f6fcf15: Kinfold reruns a safety check of Codex, OpenCode or Goose that a timeout or a usage limit cut short. That tool used to stay stopped until you pressed Check again.
- f6fcf15: `kinfold install --yes` says when it replaces a saved model on a service it does not know. On macOS, `kinfold install`, `kinfold update` and `kinfold status` cover the keychain item of a fallback's key.
- 42721e6: A hub or device on an older Kinfold no longer resets a Save agent to Default when it saves observer settings. Kinfold still reports and skips an agent with an invalid observer setup.

## 0.6.2

### Changed

- 8bec142: Run `kinfold install` again after updating if you run Kinfold from a source checkout. The source files moved, and the install points your hook, MCP, plugin and service entries at the new paths. Installs of the released program need no action.

## 0.6.1

This release carries the fixes from the 0.6.0 audit, security fixes included.

### Breaking Changes

- e374e0b: BREAKING: A new install checks for updates daily and tells you, and installs nothing by itself, because releases are not signed yet. Choose automatic patches with `kinfold install --updates patch`. An install already at `patch` keeps it.
- e374e0b: BREAKING: `kinfold central join <hub>` asks for the pairing code or reads it from stdin. The code still works on the command line and in `kinfold install --central-code`, with a warning, since other programs on the machine can read a command line.
- e374e0b: BREAKING: The daemon makes a new token at every start. A script that saved `daemon.token` must read it again.
- e374e0b: BREAKING: Kinfold reads `KINFOLD_SQLITE3MC_LIB` only under `NODE_ENV=test`.

### Changed

- 67f4a4b: `kinfold install` runs each agent's CLI once to read its version, a few at a time. It used to run each one twice, one after another.
- 67f4a4b: `kinfold install` stops when you or an agent save a config file (`~/.claude/settings.json`, `opencode.json`, a shell startup file) while it runs, and asks you to run it again. Before, it wrote its own copy over your change.
- 67f4a4b: `kinfold install` checks a port you type, and asks again when another program holds it.
- 67f4a4b: `kinfold uninstall` names only the key store entries that exist. It used to print a "kept keychain entry" line, with a delete command, for every provider Kinfold knows.
- 67f4a4b: Your browser keeps the dashboard's script and style files between visits. The MCP timeline answers faster through a new index (schema 20, added on first start).
- 2fb269c: Tightening retention on a long history no longer holds the daemon for seconds. Retention deletes 500 memories and summaries at a time, up to 10,000 per run, and carries on in the next run 10 minutes later.
- 2fb269c: Deleting memories is faster on a large store through a new index (schema 19, added on first start). The dashboard's metrics page reads its turn times through an index and reuses a summary for 30 seconds.

### Fixed

- e374e0b: `kinfold project merge` and `kinfold project split` work again. The daemon answered 400 to every request.
- e374e0b: `kinfold dashboard` signs in only the browser it opened, through a one-time secret, so another program on the machine can no longer take the session by asking first. If the browser has not signed in after a few seconds, the command prints the address to open by hand.
  - A page on another 127.0.0.1 port can no longer trigger a backup download, use up the update banner or call the hub with your dashboard session.
- e374e0b: Kinfold no longer keeps the contents of a sensitive file an agent writes or edits (`.env`, `*.pem`, `id_rsa` and the like), or a command that names such a file. Before, it withheld only the output.
  - The secret scan flags rows stored before this fix, so you can redact them.
  - Kinfold also redacts a private key cut off before its END line.
- e374e0b: A memory title containing the word "constructor" no longer stops that project's session-start memory from updating.
- e374e0b: An observer setting can no longer send the Claude login token to another provider's address, and the observer no longer follows redirects. After a crash, clients no longer send the daemon token to whatever holds the port.
- e374e0b: Purge and redaction also remove the embedding from the search index. They used to leave a copy there.
- e374e0b: `kinfold restore` refuses a backup with database triggers or a damaged database.
- e374e0b: The hub checks who sent a request before it reads the body, and a device name can no longer carry terminal control characters. Install no longer loosens a locked OpenCode folder.
  - Three downloads now stop at a size limit while downloading, and the port picker and the printed status command no longer trust input they should not.
- 2fb269c: The daemon answers right after a sleep or a restart, while it works through waiting captures. It used to store the whole backlog before it listened for requests; now it stores 200 captures at a time and serves requests in between.
  - It asks git for a folder's project once per batch. When git times out, it asks again after 30 seconds, where it used to ask for every capture. MCP reads skip the walk through a repo's history.
- 2fb269c: Capturing a long single line (a base64 blob, a minified bundle, a long dotted name) no longer hangs the capture hook. Redaction took seconds to minutes on such lines, so the agent killed the hook and you lost the event.
  - Redaction finds the same secrets as before, with one limit: a key name that runs on for more than 256 characters after the word `token`, `password` and the like no longer counts as a key name.
- 2fb269c: You can page through search results that match any term. Page 2 of such a search came back empty under the heading "matched every term".
- 2fb269c: `sh install.sh --observer-token-stdin` reads the token you pipe in. On a machine with a terminal it read the terminal and dropped the piped token.
- 2fb269c: `kinfold uninstall` no longer stops when one agent's config file is not valid JSON. It leaves that file alone, prints `<agent>: skipped; <file> is not valid JSON`, and still removes the service, the other agents' wiring and the program.
- 2fb269c: OpenCode and Kilo sessions that start while the daemon is down get their memory pack without waiting for the next compaction. Text from before a compaction no longer reappears after it.
- 2fb269c: In a long session, the observer no longer saves restatements of memories as new ones. It now sees the 40 memories the session received last.
- 2fb269c: Restoring a backup during an embedding change waits for the change and no longer opens the store twice. Background indexing no longer stalls for good when the local embedding worker exits without an error.
- cec4d3e: On Windows, the daemon keeps answering while it drops an old embedding index after you switch embedding models. On a Windows CI runner, a write waiting behind each checkpoint held it for 2.4 to 3.7 s.
  - When the daemon stops, it waits up to 10 s for its last checkpoint, so a slow one no longer leaves the store file open on Windows.
- 67f4a4b: `kinfold findings --purge <id>` finds a pending finding however old it is. It looked only at the newest 100, so after a rules update an older one read as "no pending finding".
- 67f4a4b: The dashboard's Overview and Impact pages show a purge or a retention change at once. They kept the old counts for up to ten minutes.
- 67f4a4b: `kinfold backup` flushes a backup to disk before it reports it. A backup whose worker stops answering fails after 30 minutes with an error.
- 67f4a4b: OpenCode and Kilo sessions still in use keep their memory after the plugin has seen more than 256 sessions. The plugins also tell the daemon about new events once per burst, where they used to do it once per event.
- 67f4a4b: On a hub, a paired device can no longer attach a memory to another device's session through an import.
- 67f4a4b: Events that failed on an old observer key retry within two minutes after you replace it. The daemon used to ask the key store every 30 seconds until then, which on macOS starts a program each time.
- 67f4a4b: The daemon keeps answering during `kinfold scan`, `kinfold watch` with a filter, and a long Claude Code turn with the impact test on. It also stops cleanly when `daemon.json` is unreadable.

## 0.6.0

### Breaking Changes

- ab2b658: BREAKING: The dashboard is closed unless `kinfold dashboard` is running. The command stays in the foreground, opens your browser already signed in and prints a live log of requests and of steps such as a sign-in, a backup, a restore or a settings change.
  - The log shows each request's method, path, status and time.
  - Ctrl-C, closing the terminal or SIGTERM signs out the pages the command opened and prints "Signed out; the dashboard is closed." If the command is killed, the dashboard closes within 15 seconds.
  - You can run several `kinfold dashboard` commands at once; each signs out only its own pages. An open page whose own command ended shows "Dashboard closed; run `kinfold dashboard` to open it again", even while another command keeps the dashboard open.
  - The browser opens at `http://127.0.0.1:<port>/dashboard/login` on macOS, Linux and Windows. It can claim the sign-in once, within 60 seconds, and only from the dashboard's own origin. No code or token appears in a URL, a process's arguments or the terminal.
  - `kinfold dashboard --print` prints a link for a script or a browser through an SSH tunnel. It keeps the dashboard open for 12 hours or until `kinfold dashboard --close`.
  - Capture, recall, central memory and the hub keep running either way. You stay signed in through an update's daemon restart.
- cf479c0: BREAKING: Update notices no longer go into an agent's model context. Claude Code, Codex, Gemini CLI and other agents with a user line still show them there, OpenCode and Kilo Code show a toast, and Copilot CLI uses its progress line.
  - For Cursor, Cline, Kiro, Antigravity and other agents with no user line, look in `kinfold status`, the dashboard or `kinfold watch`, which now prints the notice once.

### Added

- f3e3add: Share one memory across your devices over Tailscale. `kinfold central serve` makes a machine the hub, and `kinfold central join <hub> <code>` points a device at it, so the device's agents capture into and recall from the hub's memory.
  - Joining copies in the projects the hub lacks and leaves the device's own memory as it was. Captures wait on the device while the hub is away.
  - Only nodes of the hub's own Tailscale user can pair, and each device signs every request with its own key. A device can read and capture; purge, retention, backup, restore, encryption and observer settings stay with the hub.
  - Manage it with `kinfold central devices`, `remove`, `invite`, `leave` and `import --project`. `kinfold status` and the dashboard show the mode.
- c8a84e1: Semantic search runs on a bundled local model by default: all-MiniLM-L6-v2, on your CPU. It is free, works offline and sends no memory text off the machine. The program is about 36 MB larger.
  - OpenRouter and a local LLM server on loopback (Ollama, LM Studio) are opt-in. Pick one in the wizard, with `--embeddings`, or on the dashboard's Models page.
  - When you switch, Kinfold builds the new per-project sqlite-vec index in the background and search keeps using the old one. A store that already has OpenRouter vectors stays on OpenRouter until you switch.
- fe1b38b: Write summaries with your own API key: pick `anthropic-api`, `openai-api`, `gemini-api`, `qwen-api` (DashScope) or `openai-compatible`. The last one takes any OpenAI-style server, including Ollama and LM Studio on this machine with no key.
  - `goose-cli` runs the observer through a provider key you gave Goose, after the same planted-instruction safety check as Codex and OpenCode.
  - `--observer-endpoint <url>` sets the address for the endpoint providers. The dashboard's Models page offers every provider with its key entry and address.
  - Setup says why an agent's own CLI cannot run its summaries. It lists Auggie, which you cannot pick until a live run proves it safe.
- cf479c0: Choose how Kinfold updates: `off`, `notify` or `patch` (the default). Set the level in the wizard, with `kinfold install --updates <level>` or on the dashboard. Kinfold asks before it installs anything bigger than a patch.
  - At `patch`, Kinfold downloads a minor or major release in the background and checks it against `SHA256SUMS`. It offers the release once at session start (`Kinfold 0.6.0 is ready · 3 changes, 1 breaking · kinfold update to install`) and on the dashboard, with its changelog lines and an Install button.
  - `--beta` offers prereleases the same way.
  - Existing installs keep their choice: update check off is `off`, auto-update off is `notify`, anything else is `patch`.
- cab9513: See why Kinfold recalled a memory or left it out with `kinfold watch --debug`. It shows the hook's wait, whether the daemon answered in time, the search, each candidate with its distance and matched terms, and the tokens sent.
  - The search line says keyword or meaning, the embedding model and the prompt's terms. The output also covers new memory from other sessions, each observer run and each session-start pack.
  - At a Claude Code turn end it prints the turn's usage from the transcript beside the tokens Kinfold added. `--json` prints one JSON object per event.
  - The daemon records the trace only while a debug watch is connected and keeps the last few hundred events in memory, gone after a restart. The prompt hook makes no extra request for it.
- cf12bcf: Merge and split projects by hand: `kinfold project list` shows each key with its counts, `kinfold project split <key>` undoes a merge exactly and keeps the key apart, and `kinfold project merge <old> <into>` joins a folder git cannot match.
  - Merge and split are dry runs without `--yes`, and run on the hub in central mode.
- 8c68a36: Run the claude-cli observer on a long-lived token from `claude setup-token` when a machine's login keeps expiring. Paste it in the dashboard's Settings or run `kinfold install --observer-token-stdin`; setup also offers it when the login is failing.
  - Kinfold keeps the token in the system key store and passes it only to the observer's `claude` run, in `CLAUDE_CODE_OAUTH_TOKEN`. Uninstall removes it.
  - `kinfold status` says which login the observer uses, and tells you to run `claude setup-token` again when the token stops working.

### Changed

- 8b108bd: The dashboard is rebuilt. Overview says whether Kinfold is working and what it saved this week, and lists what needs you: failing summaries, an old backup, a release ready to install, or a hub it cannot reach.
  - Sort, filter and page through Sessions, Memory and Activity. A row opens in a side panel, and the address keeps the page, the filters and the open row. You can sort Memory by how often Kinfold recalled each memory.
  - Activity lists recalls, saved memories, summaries and why they failed, backups, restores, updates, sign-ins and devices joining, and keeps them for 90 days. You can download the daemon log there.
  - Impact shows tokens saved two ways, never added together: measured by the impact test, or an "up to" estimate where nothing is measured yet. It says "No measurable saving yet" when the difference is within normal variation, and shows the cost when memory adds tokens.
  - Settings groups agents and summaries, search, updates, central memory, data and retention, and privacy, and says what each setting does. Dark mode follows your system.
  - The store moves to schema 18, which records each session's device, each memory's recall count and the summary run that wrote it. Records from before the upgrade say they were not recorded.
- cf12bcf: Each repo is now one project. Kinfold keeps each repo's first commit, so a renamed remote, a fork and a clone with no remote merge into the newest key with a remote on their own. An upgraded store does this once for the projects it already holds.
  - `kinfold status`, `kinfold watch` and the install output say each merge once.
  - A session you resume after renaming its remote moves to the new key, so the prompt line, the turn end, watch and Sessions name one project.
- cf12bcf: Recall ranks your own words before pasted text, leaves out the wrappers agents add to a prompt (pasted-content tags and their ids, system reminders), and matches on the 8 rarest words your memory holds.
- cf12bcf: Session-start lists put status notes such as "CI run green" after lasting memory and drop them after a day.
- e0c7cce: A running prerelease checks the beta channel for updates. Installing a prerelease turns the beta channel on unless you pass `--no-beta`.
- 86f2852: WSL stays in preview. Tests now cover every agent's wiring in a linked distro, including hooks that write into the Windows memory and recall read back from Windows.
  - A CI job installs the built programs on a Windows runner and runs the Linux build in an Ubuntu WSL2 distro. GitHub's Windows runners refuse mirrored networking, so only fakes check the hop from the distro to the Windows daemon.

### Fixed

- cf12bcf: Recall reaches your prompt on a large, busy store. On a 30,000-memory hub the daemon took 1.5 to 10 s, so the hook gave up and the model got nothing; it now answers in tens of milliseconds.
  - The daemon answers by one deadline with what is ready and offers the rest with the next prompt. It offers memory from a late answer once more, and counts it as sent after a second late answer.
  - The prompt's reads and the dashboard's size, metrics, facets and memory browse run in worker threads with their own read-only connections.
- e0c7cce: Prompts on a large hub get both new and related memory again. The daemon reads the two at the same time, so when one read is slow you still get the other.
  - Keyword matching is about three times faster on a cold 30,000-memory store, through a new index (schema 17).
- e0c7cce: The daemon answers right after a start or an update, without waiting on git. It logs what held it when anything does for more than a second.
- e0c7cce: `kinfold size` answers from a kept report on a large store, and a request that times out says so.
- e0c7cce: `kinfold watch --debug` no longer calls a sent memory refused when the previous prompt also found it, and words the term rule as "2 terms matched, 3 needed".
- 8c68a36: A hub keeps answering while it re-indexes a large store. On a 700 MB encrypted store, index upkeep held the daemon for 2 to 3.5 seconds once a minute, so /health, recall and a paired device's dashboard waited.
  - Upkeep works in small slices and drops an old index a chunk at a time. Checkpoints run on their own worker, since one could hold the daemon for seconds on Windows.
  - The daemon log names the slow step, now including the data scan, retention, the observer's work and each request.
- 8c68a36: A paired device tells a busy hub from one it cannot reach. A timeout says `<hub> is busy and didn't answer in time` and retries quietly, a refused connection says it cannot reach the hub, and a pairing, sign-in or version refusal names that reason.
  - Dashboard pages wait longer for the hub than recall does.
- 8c68a36: Kinfold names an expired or missing login when the claude, codex or opencode CLI prints its error as a JSON array, as JSON lines, after a notice line or as an error event. It used to say "its command-line tool stopped with an error".
- f940f94: The central hub starts on a Mac that runs the Tailscale app. The app's command needs `TERM`, which the daemon runs without, so the hub never listened; Kinfold now sets it.
  - `kinfold status` says which of three things went wrong: the tailscale command failed (with its first line of output), Tailscale is not running or not signed in, or the command is not installed.
  - A `kinfold central join` that times out tells you to look for the firewall prompt on a Mac hub. `kinfold central serve` and `invite` mention that prompt on macOS.
- f940f94: Kinfold no longer retries a failing observer provider at full speed. It waits a minute after a failure, doubling up to an hour, and starts over after a success, a change to that provider's settings, a passed test in the dashboard or a new key.
- f940f94: Kinfold says which observer provider is failing and what to do, in `kinfold status`, the dashboard and `kinfold watch --debug`. An expired login, a missing login and a usage limit each get their own name, read from the CLI's own error text.
  - For example: "claude-cli: the login Kinfold uses has expired; run `claude auth login` in a plain terminal (not one with CLAUDE_CONFIG_DIR set)".
  - A login problem waits the full hour, and its events stay pending, so you lose no summaries while it is down. Kinfold caps the error text at one line and redacts it.
- cab9513: Pressing Install on the dashboard no longer ends at the sign-in page, because your session survives a daemon restart. Sessions keep their 12-hour expiry and sign-out.
  - Kinfold keeps them in `dashboard-sessions.json` in the data folder (mode 0600, holding only hashes of the session secrets), and uninstall removes the file.
- cab9513: With the beta channel on, a newer beta no longer holds back automatic patches of the release you run. At `patch`, Kinfold installs the newest patch and still asks you before it installs the beta.
- cf12bcf: In the install wizard, a line feed left over from Enter no longer turns a yes or no question to No.

## 0.5.0

### Added

- 20448a8: See what Kinfold recalls. After each prompt the agent shows a line naming the memories Kinfold sent, and a session starts with a short list of recent memories. `kinfold watch` prints the recall line for every agent.
  - Claude Code, Codex, Gemini CLI, Qwen Code, Factory Droid, Junie and Auggie show it through `systemMessage`, OpenCode and Kilo Code as a toast, Amp as a notification and Copilot CLI on its progress line.
- 20448a8: Read each turn's prompt, recalled memories, reply and saved memories on the dashboard's new Sessions page. Kinfold stores replies in `prompts.reply_text`, and they follow prompt retention.
- 20448a8: The Metrics page shows the tokens Kinfold adds to context, observer tokens and embedding calls.
  - Turn on the impact test with `--holdout` to compare token use. It skips recall on about 1 in 10 Claude Code prompts.
- 20448a8: Turn the observer off per agent with `--observer <agent>=off`, the wizard or the dashboard.
- 20448a8: Undo a restore with `kinfold restore --undo`, which switches back to the store the restore replaced, keys included. The Backup page offers the same.
- 20448a8: See what fills your store. `kinfold size` and the dashboard's Data page break it down into prompts, replies, events, observations, summaries, vectors and other.
  - Past the size warning, a line names the largest part and the setting that trims it, such as `warning: replies are 61% of 2.1 GB; set prompts retention to trim them`.
- 20448a8: Release notes now carry the version's CHANGELOG.md section. Releases come from changesets and wait for the maintainer's approval.

### Changed

- 20448a8: Backups made by this version carry schema 13 (migrations 12 and 13), which older versions refuse. Older backups restore here.
- 20448a8: The wizard's observer question offers only the CLIs installed on this machine.

### Fixed

- 20448a8: Kilo Code captures again, with its own plugin and a recall toast. Kilo refused the plugin Kinfold wrote for it before, so Kinfold captured nothing from it.
- 20448a8: A second CLI restore refuses at once, and uninstall and first install stop with a message while an update is running.
- 20448a8: Purge removes `turn_usage` rows. Kinfold records late answers and leaves them out of the counts.
- 20448a8: `kinfold status` gives macOS bash users the line to add when there is no `~/.bash_profile`.
