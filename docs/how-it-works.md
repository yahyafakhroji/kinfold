# How Kinfold works

## Capture

- Hooks or plugins in each agent that has them record prompts, tool calls and their results.
- Most agents without hooks can still search Kinfold's memory through MCP.
- Secrets are redacted before anything is written.

## Observations

- A background observer reads finished turns and writes short observations that cite the events they came from: decisions, fixes, gotchas, how things work.

## Context

- Where an agent's hooks allow it, Kinfold adds a small block of related memory to the agent's context at session start, on each prompt, or both.
- `kinfold status` shows which.
- A memory whose files were deleted since, or that names code that is gone, [says so on its line](recall-and-dashboard.md#when-the-code-has-moved-on).

## Search

- An MCP server gives agents `search`, `timeline` and `get_observations`.
- Install adds the server to each agent's own config, such as `~/.codex/config.toml` for Codex and `~/.cursor/mcp.json` for Grok Build (Cursor).
- Goose and Continue need the server added by hand; Warp may need a setting turned on.
- When Kinfold cannot read an agent's config, it leaves the file alone and prints the entry to add.
- The server speaks MCP 2026-07-28, which has no handshake, and the four versions before it, back to 2024-11-05.
- Search is full-text plus semantic.
- The vectors for semantic search come from a small model Kinfold carries and runs on your CPU, so it is free, works offline, and no memory text leaves the machine.
- You can pick OpenRouter or a local LLM server instead.
- See [Embeddings for semantic search](observers.md#embeddings-for-semantic-search).

## What it recalled, on your screen

- After each prompt your agent shows one line, for example `kinfold · recalled 2 · #28771 Bun 1.4.4 is pinned · #94451 Schema version from MIGRATIONS`, or `kinfold · nothing recalled`.
- At session start it shows the newest memories it put in context.
- You see both; the model sees neither.
- See [Seeing what Kinfold does](recall-and-dashboard.md).

## Memories you write

- `kinfold remember "<text>"` saves a memory of your own for the project of the folder you are in. **Add a memory** on the dashboard's Memory page does the same.
- `kinfold correct <id> "<what is true>"` replaces a wrong memory with your version. The id is the number after `#` in the recall line. In the dashboard, open the memory and choose **Correct this memory**.
- A correction hides the old memory and keeps its text. `kinfold correct --undo <id>` brings it back.
- At session start, agents are given your memories before their own.
- Nothing an agent saves later can replace a memory you wrote. Only you can correct it.
- Secrets in your text are hidden before it is saved, as in everything Kinfold stores.
- With [central memory](central-hub.md), do this on the hub.

## Pinned memories

- `kinfold pin <id>` gives agents a memory first in every session of its project, however old it is. `kinfold unpin <id>` stops that. In the dashboard, open the memory and choose **Pin this memory**.
- A project can have 10 pins, because each one costs tokens in every session. At the limit, the command lists them so you can unpin one.
- Retention never deletes a pinned memory. `kinfold purge` still does when you ask it to.
- No agent can replace a pinned memory. If one tried, its version takes over when you unpin.
- Correct a pinned memory and your correction is pinned in its place.
- With [central memory](central-hub.md), pin on the hub.

## Pausing

- `kinfold pause` stops saving and recall on this computer until you run `kinfold resume`. `kinfold pause --for 2h` ends by itself; a pause can last 30 days at most. The switch on the dashboard's Overview page does the same.
- It takes effect at once, for every agent, in sessions that are already open and with the daemon stopped.
- What you do while paused is never saved, even after you resume.
- An agent keeps what it was given earlier in the same session, and can still search when you ask it to.
- Work saved before the pause is still summarised.
- `kinfold status` and the dashboard say when Kinfold is paused. So does the recall line, in agents that show one from a hook. OpenCode and Kilo Code show no message.
- With [central memory](central-hub.md), each device pauses by itself.

## Data control

- `kinfold retention` sets how long each kind of data is kept, `kinfold purge` removes a session, project or agent, and `kinfold scan` checks the store for secrets that slipped through.
- Purge shows what it would delete and asks first, and so does `kinfold findings --purge <id>`, which shows the finding and never the secret.
- A script passes `--yes`.
- Without a terminal or `--yes`, neither deletes anything.
- A purge clears the open store, and any copy of a purged event that the capture spool had set aside; retention removes that copy too once the event expires. It does not reach backups you made or the store a restore replaced (`memory.db.kinfold-replaced`), and says so when it is done. An event that was set aside and never stored goes with a purge of its session, project, agent or dates. One whose file cannot be read, or whose session was never stored, goes only with a purge of its dates or, for a file that can be read, its agent; you can also delete it by hand from the data folder's `spool/quarantine`.

## One project per repo

- Kinfold names a project by its git remote, then its repo root, then its folder.
- It also keeps each repo's first commit, which stays the same through a renamed remote, in a fork and in a clone with no remote.
- When a key turns up whose first commit another project has, the two merge into the newest key that has a remote, and `kinfold status`, `kinfold watch` and the install output say so once: `merged shared-agent-memory into kinfold (same repo)`.
- An upgraded store does this once for the projects it already holds.
- `kinfold project list` shows each key with its memory and session counts, `kinfold project split <key>` puts a merge back the way it was and keeps that key apart from then on, and `kinfold project merge <old> <into>` joins a folder git cannot match, such as a parent folder with no repo.
- Merge and split show what would move and change nothing without `--yes`.
- On a central device, run them on the hub.

## Backup and restore

- `kinfold backup <file>` writes the whole memory to one file while capture keeps running, and `kinfold restore <file>` brings it back on a fresh system.
- The dashboard's Backup page does both in the browser.
- See [Backup and restore](security-and-backups.md#backup-and-restore).

[Back to the README](../README.md)
