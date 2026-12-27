# Installing Kinfold

## What the installer does

- To install a specific release, run `npx kinfold@<version> install`, or set `KINFOLD_VERSION` for the script: `curl … | KINFOLD_VERSION=<version> sh`, or `$env:KINFOLD_VERSION = '<version>'` before `irm`.
- The curl and PowerShell installers download the program for your machine and check it against the release's `SHA256SUMS` before they run it.
- A program installed through npm checks its own bytes against the same list before `install` changes anything.
- The setup wizard asks where to keep the memory, which agents to wire, which model observes each one, whether to encrypt the store, which port the daemon uses, how to handle updates (off, tell you, or install patch releases and download larger ones for your yes) and whether to offer betas, what makes the vectors for semantic search, and whether to put `kinfold` on your `PATH`.
- The agent list shows all 23 supported agents: you can tick the ones it found, and it shows the rest as not installed.
- Add `--dry-run` to see every change first, or `--yes` to take the defaults.

- On a terminal the install runs behind one progress bar and ends with a short summary.
- The full list of steps, with paths and backups, is in `~/.kinfold/logs/install.log`, and `--verbose` shows it on screen as it runs.
- When the output is not a terminal (a pipe, a script, CI) or under `--yes`, install prints that list as plain text and asks nothing.

## As a Claude Code plugin

- This repo is its own plugin marketplace. In Claude Code, run `/plugin marketplace add yahyafakhroji/kinfold`, then `/plugin install kinfold@kinfold`. Claude Code 2.1.275 or later does both with `/plugin install kinfold --marketplace yahyafakhroji/kinfold`.
- The plugin adds one command, `/kinfold:setup`. It runs the installer with `--dry-run --yes`, shows you each change the default answers would make, and gives you the install command to run in your own terminal, where the wizard asks its questions.
- The plugin holds no hooks and no search server. `kinfold install` sets those up, so removing the plugin leaves Kinfold working, and `kinfold uninstall` is still how you remove it.
- Each version of the plugin names one Kinfold release. While a release is being built and published, `/kinfold:setup` can name a version npm does not have yet, and it then tells you to try again later.

## From the MCP Registry

- Kinfold's search server is in the [MCP Registry](https://registry.modelcontextprotocol.io) as `io.github.yahyafakhroji/kinfold`. An MCP client that installs from the registry starts it with `npx kinfold@<version> mcp`.
- The entry adds only the three search tools. Run `npx kinfold install` first: it sets up capture and creates the memory they search. Without it, each tool answers with that command.
- An agent with "yes" under Search in the [agent table](../README.md#supported-agents) gets the search server from `kinfold install`. Adding the registry entry to it as well lists the tools twice.
- The copy that npm starts hands over to the installed program, so searches work on an encrypted store and use the version you installed.
- For a memory folder other than `~/.kinfold`, set `KINFOLD_DATA_DIR` to it in the client's settings for this server.

## Your agents' config files

- Kinfold adds its own entries and keeps every other key. Before its first change it saves a copy beside the file, named `<file>.kinfold-backup-<date>`.
- With `GROK_HOME` set, Grok CLI is set up under that folder instead of `~/.grok`. Uninstall clears both.
- With `XDG_CONFIG_HOME` set, OpenCode, Kilo Code, Devin (macOS and Linux) and Zed (Linux) are set up under that folder, where they read their config. Uninstall clears both that folder and `~/.config`.
- With `OPENCODE_CONFIG_DIR` set, OpenCode is set up in that folder itself, since it then reads no other one. A relative path does not count. Uninstall clears the usual folders too.
- A config that is a link, as in a dotfiles folder, stays a link: Kinfold changes the file it leads to.
- When a config cannot be read (comments in a JSON file, a typo) or its link leads to a folder you cannot write, Kinfold leaves it as it is, names it, and sets up everything else.

## Where the program goes

Install copies the program to the `bin` folder of the memory folder (`~/.kinfold/bin` by default) and starts the daemon as a user service: a LaunchAgent on macOS, a systemd user unit on Linux, a scheduled task on Windows.

## The `kinfold` command

On macOS and Linux, install links `~/.local/bin/kinfold` to the installed program. If `~/.local/bin` is not on your `PATH`, the wizard asks before it adds one marked block to your shell's startup file, after backing the file up:

| Shell | File |
| --- | --- |
| zsh | `~/.zshrc`, or `$ZDOTDIR/.zshrc` |
| bash | `~/.bashrc`, and also `~/.bash_profile` when that file exists, since a login shell reads it instead |
| fish | `~/.config/fish/conf.d/kinfold.fish`, a file of its own |

When the startup file is a link into a folder you cannot write, as with Nix or some dotfiles setups, install leaves it alone, names it, prints the line to add and sets up everything else. For any other shell, install prints the line to add. On Windows it adds `~\.kinfold\bin` to your user `PATH`, with no admin rights. The command works in terminals you open afterwards, and the summary gives the one line that makes it work in the current one.

- `--path` adds it without asking. `--no-path` adds nothing, and removes the link and the block if an earlier install added them.
- Install records your answer and follows it on later runs. It does not repeat a change you declined or restore a block you deleted.
- Install leaves an existing `~/.local/bin/kinfold` alone unless it is Kinfold's own link.
- An install in a folder other than `~/.kinfold` gets no link. Run it as `<folder>/bin/kinfold --data-dir <folder>`.
- If you installed before this step existed, an automatic update does not add the command. Run `~/.kinfold/bin/kinfold install` in a terminal and the wizard asks.

`kinfold status` shows whether `kinfold` resolves on your `PATH` and to which program. The docs say `kinfold`.

[Back to the README](../README.md)
