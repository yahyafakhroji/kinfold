# Seeing what Kinfold does

## The recall line

- Kinfold builds the line from the memory ids it sent with that prompt, so the line and the model's context match.
- It names two kinds of memory: memory related to your prompt, and memory other sessions wrote since this one last received any.
- A missing line means Kinfold did not run.
- If the daemon is down, the line says so and your prompt is captured once the daemon starts.

## When the answer is slow

- The hook waits 200 ms for the daemon, counted from when it asks, so time the daemon was too busy to read the request counts too.
- The daemon answers by about 150 ms with what it has, and anything still being looked up then (a slow store read, an embedding) comes with your next prompt, marked as from the previous prompt.
- If an answer arrives after the hook stopped waiting anyway, its new memory is offered again with the next prompt, once.
- Memory that two late answers carried counts as sent, so a run of slow answers cannot repeat it forever.
- It stays searchable.

## What the search reads

- The wrappers agents put around a prompt are left out of the search: the `<pasted_content id="...">` tags and their ids, system reminders and slash-command blocks.
- Your own words count before pasted text, and of up to 16 candidate words Kinfold keeps the 8 rarest that its memory holds.
- A word found in more than one memory in ten is too common to tell memories apart.

## What a session starts with

The session-start list ranks lasting memory first: decisions, fixes and how things work. Status notes such as `CI run green`, `PR #8 checks pass` or `Task 9 commit pushed` come after every lasting memory and leave the list after a day. They stay in the store and in search.

## When the code has moved on

Kinfold compares what each memory cites with the project's git history, and says so on the memory's line:

| Note | Meaning |
|---|---|
| `(its files were deleted)` | Commits made after the memory deleted every file it cites. One cited file that is still there, or that git never tracked, means no note. In the session-start list it comes after other lasting memory. |
| `(no longer in the code: oldName)` | A later commit took a function, constant, flag or type that the memory names out of the code, and it is nowhere now. The memory keeps its place, since the rest of it may still hold. |

- The note is a fact about the code and does not say the memory is wrong. Nothing is hidden or deleted, and the note goes at the next check if the file or name comes back.
- `get_observations` also lists each cited file that was renamed or deleted.
- "The code" is the branch checked out where your latest session ran, plus the default branch. A name that only left a document or a changeset gets no note, and names are not checked in a repo with submodules. A file missing only on a feature branch gets no note.
- The daemon looks for new commits every 5 minutes, in projects used in the last two weeks, and checks each project again once an hour for memory that arrived late. It checks up to 5,000 of a project's newest memories, only reads the repo, and never makes a prompt wait.
- Projects without git get no notes. Neither does the memory on a [hub](central-hub.md) that has no copy of the repo.

## Where it shows

| Agents | How |
|---|---|
| Claude Code, Codex, Gemini CLI, Qwen Code, Factory Droid, Junie, Auggie | A message from the hook, on session start and on each prompt. Codex and Droid style it as a warning. |
| OpenCode | Toasts: the list when a session starts, then a line for each prompt. Install adds a small folder, `kinfold-recall`, beside the plugin in `~/.config/opencode/plugins/`. |
| Kilo Code | The same toasts. Install writes `~/.config/kilo/kinfold-recall/tui.js` and adds its path to `plugin` in `~/.config/kilo/tui.json`, after a backup. Uninstall takes out only that entry. |
| GitHub Copilot CLI | An info row, through Copilot's progress line. At session start it is one line: the project, how many memories it holds, and how many are in this session's context. Built from Copilot's source, not yet checked on a live run. |
| Amp | A notification from the plugin. |
| Every other agent | `kinfold watch` and the dashboard. |

**`kinfold watch`** prints one line per prompt for every agent, with the time, the agent and the project. `--host <agent>` and `--project <name>` narrow it. Ctrl-C stops it.

- **`kinfold watch --debug`** adds the reasons.
- For each prompt it prints how long the hook waited and whether the daemon answered in time, how the search matched (keyword or meaning, and which embedding model), the prompt's terms, each candidate with its distance and matched terms and why it was sent or left out (below the cutoff, already delivered, over the 200-token budget), the new memory from other sessions, and what was sent.
- At a Claude Code turn end it prints the turn's usage from the transcript beside the tokens Kinfold added.
- It also shows session-start packs and observer runs.
- `--json` prints one JSON object per event for scripts.
- The daemon records the trace only while a debug watch is connected and keeps it in memory (the last few hundred events, gone after a restart).
- The prompt hook makes no extra request for it.

- **Sessions in the dashboard.** Open a session to read it turn by turn: your prompt, the memories recalled, the agent's reply, and the memories saved from that turn.
- Prompt and reply are the stored text after the secret scan, so a secret shows as its redaction marker.
- The AI summary of a turn is folded away under it.
- Replies follow the prompts retention setting.

## Turning the line off

Run `kinfold install --no-show-recall`, or use the switch under Privacy on the dashboard's Settings page. Memory still reaches the model.

## What it costs

The dashboard's Impact page shows, per agent, the tokens Kinfold added to context per session and per prompt, the tokens the observer spent where its provider reports them, and embedding calls. These numbers start on the day your store was upgraded, and the page shows that date.

## The impact test (opt-in)

- `kinfold install` asks about it when you pick Claude Code, and the answer is no unless you saved a yes before.
- `--holdout`, `--no-holdout` or the switch on the dashboard's Impact page turn it on or off.
- The test measures what memory changes: about 1 prompt in 10 on Claude Code goes without recalled memory, and the line says `kinfold · recall held out for this prompt (impact test)`.
- For a held-out prompt Kinfold still looks for memory, but only notes whether there was any to give. New memory from other sessions arrives with the next prompt that is not held out, and related memory is matched again to what that prompt says.
- Kinfold then reads that turn's token counts from Claude Code's transcript, and nothing else from it.
- The Impact page compares held-out turns with normal turns of the same projects, per agent, once each group has 30 turns.
- Most prompts have no memory to give, and those turns only blur the result. Once each group has 30 turns where Kinfold had memory, only those are compared. The page says which turns it uses.
- Turns recorded before Kinfold noted this count only in the comparison of every turn.
- Turns in Claude Code's own settings folder (`~/.claude/<folder>`) are left out: a plugin works there, not you. A folder that is a git checkout counts as its own project and stays in.
- A table shows the same comparison for each project that has 30 turns of each kind on its own.
- The figure is the difference of the median tokens per turn, with a 95% bootstrap interval: above zero is a saving, below zero a cost, and an interval that crosses zero reads "No measurable saving yet".
- Other agents keep full recall.
- `kinfold status` says when the test is on.

## Tokens saved

- Each session and each total shows one figure with its source on the label, and the two kinds are never added together.
- A measured figure applies the impact test's result for that agent to the session's prompts, whatever the result is. When the test compares only turns with memory, that is the prompts that were given memory, and a session with none shows no figure.
- A session in Claude Code's own settings folder shows no figure.
- Where an agent has no measured result yet, the figure is an estimate, shown as "up to": the tokens the observer spent writing the memories the session was given, less the tokens it took to read them.
- Memories written before Kinfold linked them to the run that wrote them are left out, and the estimate says it is partial.

## The dashboard

- `kinfold dashboard` opens a local page in your browser, already signed in (the command makes a one-time secret, and only the page it opens can claim the sign-in with it; the secret sits in the part of the address a browser never sends, and in no process's arguments).
- If the browser does not sign in within a few seconds, the command prints the address to open by hand, and stays running with a live log of the page's requests and steps such as a sign-in, a backup or a settings change.
- The dashboard is open only while that command runs: Ctrl-C, closing the terminal or a killed process closes it within 15 seconds and signs out the pages it opened.
- For a browser on another machine (an SSH tunnel) or a script, `kinfold dashboard --print` prints a one-time link and keeps the dashboard open for 12 hours or until `kinfold dashboard --close`.
- A sign-in lasts up to 12 hours, across reloads, more tabs in the same browser and a restart of Kinfold. Sign out ends it in every tab.
  - It has two parts: a cookie, and a key the page keeps in the browser's storage for this address and sends in the `X-SAM-Request` header. Kinfold refuses the cookie without the key, so another page or program on this computer cannot use the cookie.
  - The page cannot stay signed in if the browser blocks site data for `127.0.0.1`, and says so.
  - A script that signs in with a `--print` link gets the key as `pageKey` in the answer to `POST /dashboard/session`.
- Overview says in a sentence whether Kinfold is working and what it saved this week, and lists anything that needs you. Its switch [pauses](how-it-works.md#pausing) saving and recall on this computer.
- Sessions, Memory and Activity are tables you can sort, filter and search; a row opens its detail in a side panel, and the address keeps the page, the filters and the open row, so links and Back work.
- Impact sets the tokens memory saved beside what it cost.
- Settings and Backup hold the rest.
- Lists are paged on the daemon, so a store of 30,000 memories opens as fast as an empty one.

[Back to the README](../README.md)
