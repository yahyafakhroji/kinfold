# Command line reference

## Commands

A bare `kinfold` runs `install`.

| Command | What it does |
| --- | --- |
| `status` | Shows whether Kinfold is working, per agent. |
| `update [--dry-run]` | Installs the newer release. |
| `uninstall [--dry-run] [--verbose] [--remove-credentials] [--remove-hmac-keys]` | Removes Kinfold and keeps your memory. |
| `dashboard [--print \| --close]` | Opens the [dashboard](recall-and-dashboard.md#the-dashboard). |
| `watch [--host <agent>] [--project <name>] [--debug [--json]]` | Prints what was recalled for each prompt, live. |
| `size` | Shows how large the store is. |
| `retention [--set <events\|prompts\|observations\|summaries>=<days\|keep>] [--set warn_bytes=<n>] [--yes]` | Shows or changes how long data is kept. Without `--yes` a change is only previewed. |
| `scan` | Checks the store for secrets that slipped through. |
| `findings [--type <type>] [--all] [--redact <id> \| --purge <id> [--yes]]` | Lists what `scan` found, the most serious types first, and redacts or deletes one. |
| `purge <target> [--dry-run] [--yes]` | Deletes one target: `--session <id>`, `--project <key>`, `--host <agent>`, `--observation <id>`, or `--before <iso>` with an optional `--after <iso>`. |
| `remember "<text>" [--project <key>]` | Saves [a memory of your own](how-it-works.md#memories-you-write) for this folder's project. |
| `correct <id> "<text>" \| --undo <id>` | Replaces a wrong memory with what is true, or takes a correction back. |
| `pin <id>`, `unpin <id>` | Gives agents [this memory first](how-it-works.md#pinned-memories) in every session of its project, or stops doing so. |
| `pause [--for <length>]`, `resume` | [Stops saving and recall](how-it-works.md#pausing) on this computer, until you resume or for a time such as `30m`, `2h` or `1d`. |
| `project list \| merge <old> <into> [--yes] \| split <key> [--yes]` | Manages which key a repo's memory lives under. |
| `import claude-mem [<db>] [--yes]`, `import claude-mem --undo [--yes]` | [Copies claude-mem's memory](import-claude-mem.md) into Kinfold's, or removes what was copied. |
| `import claude-mem [<db>] --plan <file>`, `import claude-mem [<db>] --apply <file> [--yes]` | The same in two steps, to choose [where each project goes](import-claude-mem.md#change-where-a-project-goes). |
| `backup <file>`, `restore <file>`, `restore --undo` | [Backup and restore](security-and-backups.md#backup-and-restore). |
| `encrypt`, `decrypt`, `rekey` | Converts the store or changes its key. |
| `key show-recovery`, `key recover`, `key resume` | Handles the recovery code, or finishes a command that was cut short. |
| `central serve [--port <n>]`, `central serve --off`, `central invite`, `central devices`, `central remove <device>` | Runs on the [hub](central-hub.md). |
| `central join <hub>[:<port>]`, `central leave`, `central import --project <key>` | Runs on a device. |
| `hook`, `mcp`, `daemon`, `observe <session-id>` | What the agents and the service run. You rarely type these. |

Every command takes these:

| Flag | Effect |
| --- | --- |
| `--data-dir <path>` | Uses another memory folder. It wins over `KINFOLD_DATA_DIR`. |
| `--plain` | Prints plain lines on a terminal too. |
| `--help`, `-h` | Prints that command's usage and does nothing else. Without a command, prints the whole usage. |
| `--version` | Prints the version. |

## Install flags

| Flag | Effect |
| --- | --- |
| `--dry-run` | Shows every change and makes none. |
| `--yes` | Takes the defaults and asks nothing. |
| `--hosts <list>` | Picks agents, as a comma list such as `claude-code,opencode,codex,cursor`. |
| `--observer <agent>=<provider>:<model>` | Sets an observer. `local:<model>`, `openrouter-free:<id>` and `off` work too. |
| `--observer-mode <agent>=default\|save\|off` | Sets when summaries are written. See [summary modes](observers.md#summary-modes). |
| `--observer-endpoint <url>` | The address for `openai-compatible` or `qwen-api`. |
| `--observer-fallback <agent>=<provider>:<model>` | Sets the [fallback model](observers.md#when-the-main-model-is-out-of-usage); `<agent>=none` removes it. |
| `--observer-fallback-endpoint <url>` | The fallback's address. |
| `--observer-token-stdin` | Reads a `claude setup-token` token from stdin for the `claude-cli` observer. |
| `--credential-stdin` | Reads the observer's API key from stdin. |
| `--replace-credential` | Asks for the observer's key again when one is already stored. |
| `--skip-check` | Saves the observer choice without testing the model. |
| `--takeover` | When a daemon Kinfold did not start holds the port, waits while you stop it. Kinfold never kills it. |
| `--port <1024-65535>` | Sets the daemon's port. |
| `--no-encrypt` | Creates a new store in plaintext. |
| `--embeddings local\|openrouter\|local-llm:<model>@<url>` | Picks [what makes the vectors](observers.md#embeddings-for-semantic-search). |
| `--updates off\|notify\|patch` | Sets the [update level](updates.md). The older `--no-update-check`, `--no-auto-update` and `--auto-update` set `off`, `notify` and `patch`. |
| `--beta`, `--no-beta` | Turns the beta channel on or off. |
| `--path`, `--no-path` | Adds `kinfold` to your `PATH` without asking, or adds nothing and removes what an earlier install added. |
| `--verbose` | Shows every step on a terminal. |
| `--show-recall`, `--no-show-recall` | Shows or hides the recall line. |
| `--holdout`, `--no-holdout` | Turns the [impact test](recall-and-dashboard.md#the-impact-test-opt-in) on or off. |
| `--central <hub>[:<port>]` | Offers to use that hub's memory once installed. |
| `--central-code <code>` | The hub's code, so the offer asks nothing. Other programs on the machine can read a command line, so prefer typing the code. |

## Environment variables

| Variable | Effect |
| --- | --- |
| `KINFOLD_DATA_DIR` | An absolute path for the memory folder instead of `~/.kinfold` |
| `KINFOLD_PORT` | The port `kinfold daemon` listens on instead of 37811. `install` does not read it from your shell: pass `install --port <n>`, and it writes the variable into the service's settings |
| `KINFOLD_VERSION` | The release the install scripts fetch |
| `KINFOLD_NO_UPDATE_CHECK=1` | Set when you run `kinfold install`: turns off the update check, and automatic updates with it. Install saves it, since the daemon does not read your shell's environment |
| `KINFOLD_NO_AUTO_UPDATE=1` | Set when you run `kinfold install`: keeps the update check and turns off automatic patch updates. Install saves it, since the daemon does not read your shell's environment |

Two more tune when the observer runs. The daemon reads them from its own environment, so they apply to a daemon you start with `kinfold daemon`; the service install sets up does not read your shell's:

| Variable | Effect |
| --- | --- |
| `KINFOLD_SESSION_IDLE_MS` | How long a session is silent before it counts as ended, in milliseconds. Default `1800000` (30 minutes) |
| `KINFOLD_OBSERVER_MAX_WAIT_MS` | How long an event may wait for its summary while a turn is still running, in milliseconds. Default `75000` |

## Output

- On a terminal, each command draws a short frame: `status` groups its lines into sections with a mark on each row, the commands that ask (`encrypt`, `decrypt`, `rekey`, `restore`, `key recover`, `purge`, `import`) ask inside it and mask a recovery code as you type, and the ones that take a while (`backup`, `restore`, `rekey`, `update`, `import`) show a spinner and end on one result line.
- Ctrl+C at a question stops the command with nothing changed.
- Paths under your home folder are shown as `~/...`.

When the output is not a terminal, every command prints the same plain lines as before, with full paths, so scripts and logs keep working. Add `--plain` to get those lines on a terminal too, for example `kinfold status --plain`.

[Back to the README](../README.md)
