# kinfold

## 0.9.1

### Patch Changes

- a26381a: On a Mac, `kinfold key show-recovery` now says that it is waiting for your approval in a dialog, which may be on another screen. Before, it printed nothing and looked stuck.
  
  `kinfold key recover`, `encrypt`, `decrypt` and `rekey` ask for the same approval and say so too. The line goes to stderr, apart from the command's output.
- fc9d861: The dashboard runs on current versions of its page, table and icon packages. Its pages, lists and links work as before.

## 0.9.0

### Minor Changes

- 510882c: `kinfold findings` and the dashboard's Privacy settings list the most serious findings first: known key formats such as `github_token`, then values that only look random. Before, the newest came first, so a few real keys could sit behind thousands of guesses.
  
  You can also list one type: `kinfold findings --type github_token`, or the new Type menu on the Privacy settings. Both say how many findings there are when the list is cut short.
- c9a90fc: You can pause Kinfold. `kinfold pause`, or the switch on the dashboard's Overview page, stops saving and recall on this computer until you run `kinfold resume`; `kinfold pause --for 2h` ends by itself. What you do while paused is never saved, even after you resume.
  
  It works at once for every agent, also in open sessions and with the daemon stopped. `kinfold status` and the dashboard say it is paused and until when, and agents can still search when you ask them to.
  
  Also: with central memory, a pause stops only the device you run it on.
- 44fc176: You can pin a memory. `kinfold pin <id>`, or Pin this memory in its panel on the dashboard's Memory page, gives it to agents first in every session of its project, however old it is. `kinfold unpin <id>` puts it back in the usual order.
  
  Before, session start only looked at a project's newest 600 memories, so an old rule could drop out.
  
  A project can have 10 pins. Retention never deletes a pinned memory, and no agent can replace one.
  
  Also: pins are part of a backup, and they go along when a device's memory is copied to a central hub. The database moves to a new version, so update a hub and its devices together.
- fcb7859: You can now write memories yourself. `kinfold remember "Deploys go through the staging branch"` saves one for the project of the folder you are in, and the dashboard's Memory page has an Add a memory button.
  
  When a memory is wrong, `kinfold correct <id> "<what is true>"` or the Correct button in its panel replaces it with your version. The old one is kept, so `kinfold correct --undo <id>` brings it back.
  
  Agents are given your memories before their own at session start, and nothing an agent saves later can replace one you wrote. Before, a later memory backed by a tool's output could.

### Patch Changes

- e956999: The daemon answers on time when the computer is busy. On macOS and Windows it ran as background work, so other programs could hold up hooks, search and the dashboard for seconds. It now runs at the same priority as an ordinary app.
  
  `kinfold update` rewrites the LaunchAgent or scheduled task and restarts the daemon. Linux was not affected.
- b4c7a37: The impact test gives a clearer answer to whether memory saves tokens:
  
  - It now notes whether there was memory to give for each prompt, and compares only those turns once it has 30 of each kind. Until then it compares every turn, as before, and the Impact page shows how far it is.
  - It leaves out turns in Claude Code's own settings folder, where a plugin works rather than you. Sessions there no longer show a "tokens saved" figure.
  - The Impact page shows the result for each project that has enough turns of its own.
- 3bcfd8a: Prompts get fewer memories that don't help. A memory whose meaning is far from your prompt now needs three words in common with it instead of two. On Kinfold's own recall test, 57% of the memories given now help (38% before), and a prompt nothing would help gets nothing.
  
  The cost is a few helpful memories: 52% of them are given, down from 56%. Agents can still search for the rest. Nothing changes when meaning search is off or answers too late. `kinfold watch --debug` says when a memory was left out by this rule.

## 0.8.0

### Minor Changes

- 92f1500: Bring your claude-mem memory with you: `kinfold import claude-mem` copies it into Kinfold, next to the memory you already have.
  
  It finds claude-mem's database, shows which project each part goes into, and asks before it changes anything. It backs up your memory first, takes secrets out of the text before storing it, and never changes claude-mem's database. When both tools recorded a session, Kinfold's memory of it stays.
  
  - Run it again to add what claude-mem has recorded since. Nothing is added twice.
  - `kinfold import claude-mem --undo` removes what was imported, and only that.
  - `--plan <file>` and `--apply <file>` let you choose where each project goes.
  
  Imported memories name claude-mem as their writer and carry the weakest evidence level, so they never replace what Kinfold saw for itself. `docs/import-claude-mem.md` has the details.
  
  Also: when a `kinfold encrypt`, `decrypt`, `rekey` or import is killed and leaves the daemon stopped, `kinfold status` says so.
- 99d058b: Kinfold now supports Grok CLI, the `grok` terminal program, as its 23rd agent. `kinfold install` finds it, records its sessions and adds memory search. Grok drops what hooks print, so memory reaches it when it searches, not by itself.
  
  Subagents' own work is not recorded, and on Windows Grok CLI gets search only. This is built from Grok's docs and public source, and not yet checked against a live run.
  
  Grok also runs the hooks you set up for Claude Code, but without their arguments, so each of Kinfold's started the installer. Under Grok they now do nothing.
- fc91b1e: Agents that have moved to MCP 2026-07-28 can search Kinfold's memory without falling back to an older version. That version drops the opening handshake, and `kinfold mcp` spoke only versions that need one.
  
  Older agents keep working as before. `kinfold mcp` answers both kinds, and now also accepts MCP 2025-11-25. Before, 2025-06-18 was the newest.
- 24b5fd8: Recalled memory now says when the code has moved on. A memory whose files were all deleted since reads `(its files were deleted)` and ranks below your other lasting memory at session start. A memory that names a function, constant, flag or type that has left the code reads `(no longer in the code: oldName)`.
  
  Kinfold checks this against the project's git history in the background. Renamed files are followed, and nothing is hidden or deleted. The search tools show the same notes, and `get_observations` lists the files that were renamed or deleted.

### Patch Changes

- 05e0c67: Kinfold's search server is now listed in the MCP Registry as `io.github.yahyafakhroji/kinfold`, and each release updates the entry. It adds the search tools only, so run `npx kinfold install` first. An agent that already has Kinfold's search tools from `kinfold install` does not need it.
  
  `npx kinfold mcp` now starts the installed program when there is one. Before, on a Mac with an encrypted store, it could not read the store and answered "No memory yet".
  
  Also: on a machine without Kinfold, or where the installed program is damaged and the memory cannot be read, the search tools say so and give the install command instead of "No memory yet".
- 2d457d4: `kinfold install` finds Cursor under its new name, the Grok Build app. It looked for `Cursor.app` only, so on a Mac with the renamed app and no `cursor` command it reported Cursor as not found.
  
  Your memory and settings carry over, and `--hosts` still calls the agent `cursor`. `kinfold status`, the install wizard and the dashboard now show it as Grok Build (Cursor).
- 7a1d42f: API keys and tokens at the start of a line are now redacted in structured tool results too, such as those from MCP tools. Kinfold missed them there and stored them as they were. Plain text results were not affected.
  
  Keys right after a terminal colour code are caught as well. After the update, Kinfold rechecks the memory you already have. Run `kinfold findings` to see what it found, and redact or purge it there. If a real key shows up, replace it with a new one.
- 8c67a65: A memory is labelled "user-stated" only when you typed the prompt behind it. Claude Code hands a finished background task's report to Kinfold as if it were a prompt, so a memory citing that report could carry the label. It is now labelled "interpretation". Memories already stored keep their label.

## 0.7.4

### Patch Changes

- 1bd7a3e: Kinfold has a page of its own: https://hiyahya.dev/kinfold/. It explains what Kinfold does and how to install it, and the npm page now links to it.
- f036687: You can now add Kinfold as a Claude Code plugin: `/plugin marketplace add yahyafakhroji/kinfold`, then `/plugin install kinfold@kinfold`. Its `/kinfold:setup` command shows what the installer would change and gives you the command to run.
  
  The plugin holds no hooks and no search server, so `kinfold install` and `kinfold uninstall` work as before.
  
  Also: the npm package has keywords, so npm search finds it.

## 0.7.3

### Patch Changes

- dff5d01: `kinfold update` on a Mac now says that macOS asks for your password at least once for each of Kinfold's keychain items, and may ask again while the new version locks them. It used to say one dialog for each item, so the later ones looked wrong.
  
  When `HTTP_PROXY` is set and an agent runs Kinfold's plugin in Node with `NODE_USE_ENV_PROXY=1`, the plugin no longer sends your prompt and the daemon's token through that proxy. It skips the request and says to add `127.0.0.1` to `NO_PROXY`.
  
  Also: Kinfold run from source stops at the start when `HTTP_PROXY` is set and the installed Bun is older than 1.4.4, which would send its requests through the proxy.

## 0.7.2

### Patch Changes

- 447aed7: Kinfold is a smaller download: the Apple silicon program is 113 MB on disk, down from 130 MB, and 53 MB compressed, down from 62 MB.
  
  The programs are now built with Bun 1.5.0, up from 1.4.4, and leave out the parts of Bun that Kinfold does not use. The third-party notices name the Bun, JavaScriptCore and tinycc sources of the new version.
- bf39bcd: `kinfold backup` and `kinfold restore` work on large stores, and the check of older memory after an update to the secret rules no longer slows the daemon down.
  
  `kinfold backup` failed on a store of about 1.9 GB with "a backup or restore is running", because the daemon dropped the connection after 30 quiet seconds, before the copy was ready. The daemon now keeps it open until the copy is made, for the dashboard's download too. `kinfold restore` also stopped waiting after 30 seconds, and now waits while the daemon checks a large backup.
  
  When a release changes the secret rules, the daemon checks the memory it already holds, 100 rows every 10 seconds. For each 100 it read every row still waiting, which held up everything else for 2 to 10 seconds on a store of 950 MB. It now reads only the rows it is about to check, in 5 to 45 milliseconds.

## 0.7.1

### Patch Changes

- cb66f9d: `kinfold key recover` now works after an `encrypt`, `decrypt` or `rekey` that was cut short and left no database key behind. Before, it sent you to `kinfold key resume`, which could not finish without the key.
  
  - Type the recovery code. When it opens the store, or the copy the run had made, Kinfold puts the key back and settles the run.
  - `kinfold restore` and `kinfold restore --undo` stop with nothing changed when another command began changing the store a moment earlier. Before, they could write over that command's record of how to finish.
- c2e3b04: BREAKING: With `OPENCODE_CONFIG_DIR` set, `kinfold install` now sets up OpenCode in that folder, the only one OpenCode 2 then reads. It used to write to `~/.config/opencode`, so Kinfold looked wired and captured nothing.
  
  - Run `kinfold install` again if you set the variable. `kinfold uninstall` clears that folder and the usual ones.
  - Kinfold also refuses OpenCode as an observer when the computer's system-wide OpenCode config, or the preferences an organization manages on a Mac, names a plugin. Before, it looked only for plugin files.
- ec7b305: `kinfold purge` now also deletes captured events that Kinfold had set aside and never stored, when you purge their session, project, agent or dates. Before, you had to delete those files by hand.
  
  If an earlier version redacted only the first word of a quoted passphrase, `kinfold findings` now lists the words it left. Nothing stored changes until you run `kinfold findings --redact <id>` or `--purge <id>`.
- 471e0bc: A very long prompt with many unclosed tags no longer holds up the daemon. A 400 KB prompt of that kind took 1.6 to 7.6 seconds to read, and one pattern took minutes.
  
  - The first event from a large repository no longer makes every other request wait while git walks its history. The daemon looks for the first commit in the background.
  - On a device connected to a hub, time a request spent waiting on the device now counts toward the prompt's time limit. When too little is left, the device does not ask, so the hub no longer records memory as shown that your agent never received.
  - `kinfold install` finishes when your shell's startup file is a link into a folder you cannot write, as with Nix. It names the file and prints the line to add. Before, the install stopped there.
  
  Also: the dashboard's Activity page no longer blames an observer's settings when its installed version did not pass Kinfold's checks.
- fc32d95: BREAKING: Recalled memory now says `tool-backed` where it said `tool-verified`. The label means a tool's output was cited for the entry, and nobody checked the entry against that output.
  
  - The `search` tool's `evidence` filter takes `tool-backed`, and still takes `tool-verified`. Stored memory does not change, and devices and hubs on different versions keep working together.
  - On Windows, Kinfold also refuses OpenCode as an observer when the policy an organization sets in the registry names a plugin, since that plugin would run inside the observer.

## 0.7.0

### Minor Changes

- 32b3efb: Codex and Cursor can now search your memory. `kinfold install` adds the Kinfold search server to Codex's `config.toml` and Cursor's `mcp.json`, and an existing install gets it on the next `kinfold install` or `kinfold update`.
  
  - The agent table and `kinfold status` said both could search, but install had wired only their hooks.
  - Your other servers, settings and comments stay as they are, and uninstall takes out only the Kinfold entry.
  - When Kinfold cannot edit the file safely, such as a `config.toml` with inline tables, install leaves it alone and prints the lines to add.
- b185cf2: Releases are signed, and `kinfold install` and `kinfold update` refuse one that isn't. The signature covers the version and the checksums, so a program replaced on GitHub, or an old release offered as a new one, stops the update with nothing changed.
  
  The public key is built into the program, so the check starts with the first update after this one.
  
  Also: a release has one more file, `SHA256SUMS.sig`.

### Patch Changes

- 32b3efb: BREAKING: `kinfold <command> --help` prints that command's usage and exits 0. `kinfold status --help` used to be a usage error, and `kinfold hook --help` and `kinfold mcp --help` started the command.
- 7bfa198: BREAKING: The dashboard signs out open tabs once with this update, and its session cookie alone no longer reads or changes anything. Run `kinfold dashboard` again to sign in.
  
  - The page now also sends a key that only its own address can read. Kinfold refuses the cookie without it, so another page or program on this computer cannot use the cookie.
  - Reloads, more tabs, `kinfold dashboard --print` links and later updates keep you signed in as before.
  - If your browser blocks site data for `127.0.0.1`, allow it. The sign-in page tells you when that is the reason.
  - A script that signs in with a `--print` link must send the `pageKey` from the sign-in answer as the `X-SAM-Request` header. That answer is now status 200 with a body, where it was 204.
  - Downloads of a backup or the daemon log from the dashboard now start with a link that works once, and the page says why when one cannot start. `kinfold backup` is unchanged.
- 7bfa198: Fix delete buttons on the dashboard that could act on the wrong record or project, a Backup page that lost sight of a running restore, and removed records that stayed on screen.
  
  - A double click on "Remove the record" of a leak finding no longer confirms itself. Opening another memory starts Forget from its first step again.
  - The preview of what a removal would delete is shown only for the project and agent you asked about.
  - The Backup page follows a restore after a reload, keeps going through a short loss of contact, and holds its buttons until the restore ends.
  - After you remove memory, every page asks for its records again.
  - A list link to a page that no longer exists opens the last page.
  - Closing the side panel puts the keyboard back on the row you opened, and the list stays readable beside the panel.
  - Hidden and direction-changing characters in stored text can no longer rearrange what stands around them.
  
  Also: the list of a provider's models is answered only to the dashboard's own page.
- 8b50bfb: With `HTTP_PROXY` set, Kinfold no longer sends requests for its own daemon, for the hub or for a local model server through the proxy.
  
  Before, the proxy received those requests, with the daemon's token and the text of your prompts in them, and recall stopped working because the daemon was never asked. If your proxy keeps logs, treat them as holding prompts. Requests to the internet, such as the update check and OpenRouter, still use the proxy.
  
  Also: in an OpenCode or Kilo built on a Bun older than 1.4.4, which cannot go around a proxy, Kinfold shows no recall while `HTTP_PROXY` is set, unless `NO_PROXY` lists `127.0.0.1` (`no_proxy` too, if you set both).
- b3fe9ba: BREAKING: A device sends nothing to its hub while Tailscale is down on that device. Captures wait and recall says the hub is unreachable. `kinfold central join` says that Tailscale is not up.
  
  Before, the device called the hub's address anyway, over whatever network it was on. Kinfold looks for Tailscale's address on the device's own network interfaces. A device that runs Tailscale in userspace mode, or reaches the tailnet only through its host as a container or virtual machine can, has no such interface and can no longer use the hub. Run Tailscale on the device itself, with its network interface.
  
  Also: the hub refuses requests sent by web pages or addressed to another name; a device whose hub does not take its captures waits longer between tries, up to a minute, and sends as soon as a prompt or `kinfold status` finds the hub answering.
- b3fe9ba: BREAKING: `kinfold central remove <name>` removes nothing when two paired devices share that name. It lists their ids and exits 1, so you can remove the right one by id. Before, it removed whichever had paired first.
  
  `kinfold purge` and `kinfold findings --purge` print one more line when they are done, naming what they do not reach: backups you made, and the store a restore replaced (`memory.db.kinfold-replaced`). A purge now also deletes any copy of a purged event that the capture spool had set aside, and so does retention once the event's text expires.
- 32b3efb: BREAKING: With `XDG_CONFIG_HOME` set, `kinfold install` now sets up OpenCode, Kilo Code, Devin and Zed in that folder, where they read their config. It used to write to `~/.config`, so Kinfold looked wired and captured nothing.
  
  - This applies to OpenCode and Kilo Code on every system, Devin on macOS and Linux, and Zed on Linux.
  - Run `kinfold install` again if you set the variable; it keeps the agents you had chosen and sets them up in the new folder. `kinfold update` does the same. `kinfold uninstall` clears both folders.
- 32b3efb: BREAKING: `kinfold install` and `kinfold uninstall` skip an agent whose config they cannot read, name the file and the reason, and finish the rest. One settings file with a comment or a typo used to end the whole install with an error.
  
  - This covers Claude Code, Codex, Cursor and OpenCode. The other agents already worked this way.
  - A script that relied on the failed exit code should look for the skipped line in the output.
  - A config that is a link, as in a dotfiles folder, stays a link, and Kinfold changes the file it leads to. Install used to put a plain file in place of the link.
  - `kinfold uninstall` gives these agents their file back byte for byte when nothing in it changed since the first install, and removes a `hooks.json` that Kinfold made, unless a later install had to rewrite it; that one stays with Kinfold's entries taken out.
- 6456ccc: `kinfold key resume` now recovers from three interrupted runs it used to refuse, and `kinfold encrypt`, `rekey` and `restore` no longer remove a database key they did not write.
  
  - `kinfold key resume` finishes a `rekey` or `decrypt` that stopped while it was replacing or deleting the old key. It also clears a run that was killed while it copied `memory.db`, once it has checked that the store is untouched. Before, it refused, and every other key command sent you back to it.
  - `kinfold encrypt`, `decrypt` and `rekey` look at the store again after you answer their prompts. If another run changed the store meanwhile, they stop and leave its key alone.
  - A restore that gives up over an unencrypted store keeps `db-key-replaced`, the key of a store an earlier restore set aside.
  - Before a conversion or a restore changes anything, its journal and safety copy are synced to disk, so a power loss leaves `kinfold key resume` what it needs.
  
  Also: the daemon at start, and `kinfold key resume`, remove the copy of a backup that a killed restore left in the data folder; on Linux, storing a key removes temporary key files left by killed runs; and a restore from the dashboard is refused while `kinfold restore` runs from the command line.
- 258b794: BREAKING: Kinfold refuses OpenCode as an observer on Linux and Windows while the computer has system-wide OpenCode plugins. `kinfold observe` now runs the same safety check as the daemon before it uses a Codex, OpenCode or Goose login.
  
  - Kinfold looks for those plugins in `/etc/opencode` on Linux and `%ProgramData%\opencode` on Windows. Remove them or pick another observer. macOS already had this check.
  - When you update Codex, OpenCode or Goose, the observer waits until the new build passes the safety check. Your events stay queued, and a batch no longer runs on a build that Kinfold has not checked.
  - With your Claude login as the observer, Kinfold now reads which tools each `claude` run loaded. It refuses the reply of a build that loaded any, although Kinfold turns them all off, and keeps your events queued.
  - If the observer model repeats a secret in its reply, Kinfold replaces it with a marker before it stores the memory.
  - Session text can no longer pass for the markers that separate the blocks of the observer's prompt.
  - The next steps at the end of recalled memory now read "Unverified next steps, written by the observer model after the latest session". A script that looks for "Next steps from the latest session summary" needs the new text.
  
  Also: the daemon stays responsive with thousands of events waiting for the observer. The first start after this update adds an index to the store, which can take about a second on a large one.
- 2de82c2: BREAKING: Redaction catches more secrets, and text inside `<private>` tags no longer reaches recall. After you update, the daemon rechecks what is stored under the new rules, so `kinfold findings` may list new entries.
  
  Nothing stored is changed until you run `kinfold findings --redact <id>` or `--purge <id>`.
  
  - Quoted passwords are redacted up to the closing quote, spaces included, also in JSON held inside a JSON string. Before, only the first word went, or nothing when that word was short. A quoted text of more than eight words counts as a sentence and is treated as before.
  - A URL password that contains `@` is redacted whole.
  - Stripe live keys, GitLab tokens and npm tokens are redacted wherever they appear, and Azure keys after `AccountKey=`. Before, they were stored unless a word such as `secret` or `token` stood beside them.
  - Recall no longer matches on words inside `<private>...</private>`. They stay out of `kinfold watch --debug` and are not sent to OpenRouter when you use it as the embedder. An opening tag with no closing one is still kept as typed.
  
  Also: large text full of unclosed `<private>` tags or private key headers no longer slows the capture hook until the agent stops it and the event is lost.
- 92cff4a: Memory is no longer lost to a session when the daemon was busy as your prompt arrived: if the answer came after the hook stopped waiting, that memory is offered again with your next prompt.
  
  Before, the daemon counted only its own working time, so it could record memory as sent that your agent never received. `kinfold watch --debug` and the daemon log now show the whole wait for such an answer.
  
  The installed hook starts faster: it no longer loads the SQLite and keychain code, which it never used. On one busy Apple-silicon Mac the median tool-call hook took 6 to 10 ms less.
  
  The daemon checks a project's git remote in the background once it knows the project, so the first prompt after 5 idle minutes no longer waits for git. If you rename a remote, search and recall may use the old project name for one more request. After more than an hour of quiet the daemon asks git first, as before.
  
  Also: `kinfold watch` and the OpenCode and Kilo toasts keep telling you about an update after you change an embedding setting or restore a backup; an update notice that came too late to be seen is shown again at the next session start.
- b8f203f: `kinfold update` checks the downloaded program a second time, right before it installs it. An update can wait up to 30 minutes for your agents to go quiet, and a file that changed during that wait is now refused with nothing changed.
  
  An update that another one replaced while it waited now stops instead of installing over it, and so does one that waited longer than 45 minutes, for example at a keychain question. `kinfold restore` stops the same way when the recovery code takes that long.
  
  Also: `kinfold update` removes the partial program copy that a killed install left in the `bin` folder; npm packages are built only from programs that match the checksums on the GitHub Release.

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
