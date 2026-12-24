# Kinfold

## Tell one agent. The next one already knows.

One shared memory for 22 coding agents, encrypted on your own machines.

![A fact typed into Claude Code, then Codex opening in the same project and showing that fact as recalled memory](assets/handoff.gif)

```sh
npx kinfold install
```

| Encrypted at rest | Searched on your machine | Synced between your devices |
| :---: | :---: | :---: |
| A SQLite file, with its key in your system key store | A bundled local model, free and working offline | One of your machines is the hub, over Tailscale, with no cloud memory service |

Keyword recall on a prompt takes 63 ms or less at p95 across 30,000 encrypted memories. Tested in CI on standard GitHub runners: Linux and Windows with 4 vCPUs and 16 GB, macOS on an Apple M1 with 3 cores and 7 GB ([full results](docs/performance.md)).

Summaries are written by the model you choose: a login you already have, an API key, or a [local model](docs/observers.md) that keeps session text on your machine.

## Install

![Kinfold's setup wizard in a terminal: the list of agents, the setup questions, a progress bar and the summary of what was installed, then kinfold status in sections](assets/demo.gif)

With Node 18 or later, run `npx kinfold install`. The setup wizard asks which agents to wire and which model summarises each one. Add `--dry-run` to see every change first, or `--yes` to take the defaults. To pin a release or learn what the installer touches, see [Installing Kinfold](docs/install.md).

On macOS or Linux, without Node:

```sh
curl -fsSL https://github.com/yahyafakhroji/kinfold/releases/latest/download/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://github.com/yahyafakhroji/kinfold/releases/latest/download/install.ps1 | iex
```

| Platform | Program |
| --- | --- |
| macOS | arm64 and x64 |
| Linux (glibc) | x64 and arm64 |
| Windows | x64 |
| WSL | [preview](docs/wsl.md) |

Kinfold needs at least one supported coding agent. `kinfold status` lists them and shows which ones it found on your machine. It never asks for admin or root rights.

## How it works

```mermaid
flowchart LR
    A[Your agent works] --> B[Secrets redacted]
    B --> C[Short memories written]
    C --> D[(Encrypted on disk)]
    D --> E[Next agent recalls]
```

It's a single program with no runtime to install, and it's open source under Apache-2.0.

## Everything it does

- **Capture.** Hooks or plugins record prompts, tool calls and results, and secrets are redacted before anything is written.
- **Observations.** A background observer turns finished turns into short notes that cite their source events.
- **Context.** Where an agent's hooks allow it, related memory is added at session start, on each prompt, or both.
- **Search.** An MCP server gives agents `search`, `timeline` and `get_observations`, full-text plus semantic.
- **Visible recall.** After each prompt you see what was recalled; the model doesn't see that line.
- **Dashboard.** `kinfold dashboard` opens a local page for sessions, memory, activity and settings.
- **Data control.** `kinfold retention`, `purge` and `scan` manage what is kept.
- **One project per repo.** Clones, forks and renamed remotes of a repo share its memory.
- **Backup, hub and updates.** Back up to one file, share one memory across your devices over Tailscale, and choose how updates arrive.

## Security

- **Encrypted at rest.** A new store is encrypted unless you install with `--no-encrypt`. Its key sits in the macOS Keychain, Windows Credential Manager or libsecret. On Linux without a working libsecret, it is a 0600 file outside `~/.kinfold`.
- **Redacted before storage.** API keys, tokens, private keys and similar secrets become typed markers before an event is written. `kinfold scan` looks for any that slipped through.
- **Loopback only.** The daemon listens on 127.0.0.1. A hub also listens on its Tailscale address, where it answers only your own paired devices.
- **What leaves your machine.** Session text goes to the summary model you chose, and to its fallback if you set one. It stays local when that model runs on your machine. Observation text goes to OpenRouter only if you pick it for embeddings. A daily update check asks GitHub for the latest release; `--updates off` stops it.

[Security and backups](docs/security-and-backups.md) has the details, including recovery codes and what macOS asks you to confirm.

## Supported agents

What each agent gets depends on its hooks. Some receive memory in their context automatically, and others, such as OpenCode, find it by searching. `kinfold status` shows which.

What Kinfold wires for each agent on macOS and Linux. **Observer** is `yes` when the agent's own login can run the observer model. **Checked** is `live` when the profile was tested against a real run of the agent, and `docs` when it was built from the agent's docs. **Windows** compares Windows with the other two.

<!-- agents:start -->
| Agent | Captures | Context | Search | Observer | Checked | Windows |
| --- | --- | --- | --- | --- | --- | --- |
| Claude Code | yes | start, prompt | yes | yes | live | same |
| OpenCode | yes | no | yes | yes | live | same |
| Codex | yes | start, prompt | yes | yes | live | same |
| Cursor | yes | start | yes | no | live | same |
| Gemini CLI | yes | start, prompt | yes | no | docs | same |
| Qwen Code | yes | start, prompt | yes | no | docs | same |
| Factory Droid | yes | start, prompt | yes | no | docs | search only <sup>1</sup> |
| Devin <sup>2</sup> | yes | start, prompt | yes | no | docs | search only <sup>1</sup> |
| Kilo Code <sup>3</sup> | yes | start, prompt | yes | no | live | same <sup>4</sup> |
| Cline <sup>5</sup> | yes | prompt | yes | no | docs | search only <sup>6</sup> |
| GitHub Copilot | yes | start | yes | no | docs | same |
| Antigravity <sup>7</sup> | yes | start | yes | no | docs | search only <sup>1</sup> |
| Junie <sup>8</sup> | yes | prompt | yes | no | docs | same |
| Kiro <sup>9</sup> | yes | no | yes | no | docs | search only <sup>1</sup> |
| Amp <sup>10</sup> | yes | start, prompt | yes | no | docs | same |
| Kimi Code <sup>11</sup> | yes | prompt | yes | no | docs | search only <sup>1</sup> |
| Auggie <sup>12</sup> | yes | no | yes | no | docs | same |
| Goose <sup>13</sup> | tool results | no | no | yes | docs | none <sup>14</sup> |
| Crush <sup>15</sup> | no | no | yes | no | docs | same |
| Zed <sup>16</sup> | no | no | yes | no | docs | same <sup>17</sup> |
| Continue <sup>18</sup> | no | no | no | no | docs | same |
| Warp <sup>16</sup> | no | no | yes | no | docs | same |

1. Hooks stay off on Windows until the hook command is checked against the shell the agent runs them in.
2. Runs Claude Code's hooks when Claude Code is wired; not yet checked on a live run.
3. The config folder can't be moved with an environment variable.
4. The Windows config folder is unconfirmed, and no environment variable moves it.
5. Context on each prompt reaches the VS Code extension only, not the Cline CLI.
6. The agent's hooks don't run on Windows.
7. Tool calls are recorded without their output; later prompts in a conversation may be missed.
8. Events without a session id are not recorded; the docs show one only on session start and prompts.
9. Needs Kiro CLI V3; tool output is recorded only if the agent sends it.
10. Run `amp plugins list` to check that the plugin loaded.
11. Session-start output is dropped, so context arrives with each prompt.
12. Hook output never reaches the agent, and the assistant's reply is not recorded.
13. Records tool calls only; search needs the MCP server added to config.yaml by hand.
14. Nothing is wired on Windows; search needs the MCP server added to config.yaml by hand.
15. Hooks live in crushrc, which Kinfold can't edit safely; add the `hook add` lines by hand to record tool calls.
16. The agent has no hooks.
17. The agent has no hooks; add the MCP entry by hand, no Windows settings path is documented.
18. The agent has no hooks; search needs the MCP block added to ~/.continue/config.yaml by hand.
<!-- agents:end -->

## Uninstall

```sh
kinfold uninstall --dry-run
kinfold uninstall
```

- Uninstall removes the hooks, MCP entries, plugin, service and program.
- It also removes the `~/.local/bin/kinfold` link if it still points at Kinfold, the marked block from your shell's startup file, and the Windows `PATH` entry.
- Your memory stays in `~/.kinfold` until you delete it, and the stored credentials and HMAC keys stay unless you pass `--remove-credentials` or `--remove-hmac-keys`.
- A claude-cli token from `claude setup-token` is always removed.

## Documentation

| Page | Covers |
| --- | --- |
| [How it works](docs/how-it-works.md) | Capture, observations, context, search, data control, projects |
| [Installing](docs/install.md) | What the installer does and how `kinfold` gets on your `PATH` |
| [Observers and embeddings](docs/observers.md) | Picking the summary model, fallbacks, summary modes, semantic search |
| [Recall and dashboard](docs/recall-and-dashboard.md) | The recall line, `kinfold watch`, the impact test, tokens saved |
| [Security and backups](docs/security-and-backups.md) | Encryption, redaction, what leaves your machine, backup and restore |
| [Central hub](docs/central-hub.md) | One memory for all your devices |
| [Updates](docs/updates.md) | Update levels, patch installs, betas |
| [WSL](docs/wsl.md) | The WSL preview |
| [Command line](docs/cli.md) | Every command, install flags, environment variables |
| [Performance](docs/performance.md) | Measured search and recall times |
| [Contributing](CONTRIBUTING.md) | Building from source, changesets, releases |

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
