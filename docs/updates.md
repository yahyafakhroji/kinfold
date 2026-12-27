# Updates

- **Updates.** Pick a level with the wizard's Updates question, `kinfold install --updates off|notify|patch`, or the dashboard's Settings page.
  - `notify` is the default: it checks once a day and tells you, and nothing installs by itself.
  - `patch` also installs patch releases by itself.
  - `off` stops checking.
  - A download is checked against the release's `SHA256SUMS`, and that list has to be signed for that version with Kinfold's release key. A damaged download, a release replaced on GitHub and an old release offered as a new one all stop the update with nothing changed.
  - An install that already runs at `patch` keeps that level.
- **Patch releases** (0.2.0 to 0.2.1) install themselves at the `patch` level: the daemon checks once a day, waits until nothing has reached it for ten minutes (a hook event, a context request, an MCP read, the dashboard or a restore), then runs the same steps as `kinfold update`.
  - The updater checks for quiet again after the download and waits up to 30 minutes for it.
  - A failed update leaves the running version in place and is tried again after the next daily check.
  - The next session, `kinfold status` and the dashboard tell you when an update happened.
  - An automatic update runs its install with the agent home variables (`CODEX_HOME`, `XDG_CONFIG_HOME` and the like) that your last install ran with; `kinfold status` lists them.
- **Minor and major releases never install without you.** At the `patch` level the daemon downloads the new program in the background, checks it against that release's `SHA256SUMS`, and keeps it in `~/.kinfold/updates/` (one release at a time; a failed check deletes it).
  - It then tells you once at the next session start, for example `Kinfold 0.6.0 is ready · 3 changes, 1 breaking · kinfold update to install`, and the dashboard shows the release's changelog lines, breaking ones first, with an Install button.
  - `kinfold update` or the button installs it, after checking the downloaded program against `SHA256SUMS` again.
  - The daemon restarts during the install, so the dashboard waits for it and reloads, still signed in while `kinfold dashboard` runs.
  - Breaking lines are the release's major changes and the ones its changelog marks `BREAKING:`.
- **Betas.** `kinfold install --beta` (or the wizard, or the dashboard) offers prereleases such as 0.6.0-beta.1 the same way, each waiting for your yes, and a running beta is offered the next beta or the final release. `--no-beta` turns it off; that never downgrades, so a running beta waits for the next final release above it.
- **Where you see update news.** Claude Code, Codex, Gemini CLI and the other agents with a user line show it there, OpenCode and Kilo Code as a toast, and Copilot CLI on its progress line.
  - No update notice goes into a model's context.
  - Agents with no user line (Grok Build, Cline, Kiro, Antigravity and a few more) leave it to `kinfold status`, the dashboard banner and `kinfold watch`; their status line says so.
  - A build from a checkout is never offered an update.

[Back to the README](../README.md)
