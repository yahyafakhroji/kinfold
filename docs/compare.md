# Kinfold and other agent memory

This page sets Kinfold beside three memory tools and the memory built into three coding agents. Facts about the other tools come from their own pages, read on the date beside each source. "Not stated" means the pages read do not say.

## At a glance

| Tool | Shared between agents | Where memory is kept | Encrypted at rest | Who writes a memory | Price |
| --- | --- | --- | --- | --- | --- |
| Kinfold | Yes, [22 agents](../README.md#supported-agents) | A SQLite file in `~/.kinfold` on your machine. [One of your machines can be the hub](central-hub.md) for the others | [Yes, by default](security-and-backups.md) | [An observer model you choose](observers.md), from finished turns | Free, Apache-2.0 |
| claude-mem | Yes. It names Claude Code, Codex, Cursor, OpenCode and 11 more agents<sup>1</sup> | `~/.claude-mem` on your machine, in SQLite. Cloud Sync to cmem.ai is opt-in<sup>1</sup> <sup>3</sup> | Not stated<sup>1</sup> <sup>3</sup> | A second agent that takes notes while the first one works<sup>1</sup> | Free on your machine. Cloud Sync is $12 a month and TeamBrain $49 a seat a month<sup>2</sup> |
| basic-memory | Yes, through MCP. It names Claude, Codex, Cursor and ChatGPT<sup>4</sup> | Markdown files on your disk. A cloud workspace is optional<sup>4</sup> | Local files are plain text<sup>4</sup>. The cloud is encrypted at rest<sup>15</sup> | You and your AI write the same files<sup>4</sup> | Free on your machine. Cloud plans start at $19 a month<sup>5</sup> |
| mem0 | Not stated. It has integrations for Claude Code and Codex<sup>9</sup> <sup>10</sup> | The Claude Code and Codex integrations use Mem0's cloud and need a platform API key. The open-source library stores on your machine<sup>8</sup> <sup>9</sup> <sup>10</sup> | Not stated<sup>8</sup> <sup>9</sup> | An LLM that pulls key facts, decisions and preferences out of the messages<sup>11</sup> | A free plan, and a custom plan for higher limits or a contract<sup>7</sup>. The library is Apache-2.0<sup>6</sup> |
| Claude Code | Auto memory: not stated. Its instruction files can be shared with other coding tools<sup>12</sup> | Markdown files in `~/.claude/projects/<project>/memory/`<sup>12</sup> | Not stated<sup>12</sup> | Claude, as it works. You can edit or delete the files<sup>12</sup> | Not stated<sup>12</sup> |
| Codex | Between Codex's own local clients. Other agents are not stated<sup>13</sup> | Local files under `~/.codex`. Memories are off by default<sup>13</sup> | Not stated<sup>13</sup> | Codex, from earlier chats once they have been idle<sup>13</sup> | Not stated<sup>13</sup> |
| Copilot | Between Copilot's own surfaces, such as the CLI, VS Code, code review and the cloud agent. Other agents are not stated<sup>14</sup> | Each fact belongs to one repository and each preference to one user. By default a memory expires after 90 days without reinforcement<sup>14</sup> | Not stated<sup>14</sup> | Copilot, as a byproduct of working with you<sup>14</sup> | Available on all paid Copilot plans. Memories in context count toward tokens and AI credits<sup>14</sup> |

## Where the others are stronger

- **claude-mem** has 124,190 stars on GitHub on 2026-12-26<sup>1</sup>, and it sells a team product, TeamBrain<sup>2</sup>.
- **basic-memory** keeps memory as plain Markdown that you and your AI both write, so you can read and correct any note in your own editor<sup>4</sup>.
- **mem0** offers a hosted platform, a self-hosted server and a library, with SDKs for putting memory inside your own app<sup>6</sup>.
- **Claude Code** has memory built in, and it is on by default in local sessions<sup>12</sup>.
- **Codex** has memory built in behind one setting, and it redacts secrets from the memory fields it generates<sup>13</sup>.
- **Copilot** checks a fact's citations against the current branch before it uses the fact<sup>14</sup>. Kinfold does not check a memory against the code today.

## What Kinfold does

- **One memory for every agent.** What one agent learns reaches the next one you open, across the [22 agents Kinfold supports](../README.md#supported-agents).
- **Encrypted by default.** The store is encrypted at rest and its key sits in your system key store. See [Security and backups](security-and-backups.md).
- **Secrets removed before storage.** API keys, tokens and private keys become markers before an event is written, by the rules in [Security and backups](security-and-backups.md). Codex, Copilot and Mem0's Claude Code integration also filter secrets<sup>9</sup> <sup>13</sup> <sup>14</sup>.
- **Takes your claude-mem memory along.** `kinfold import claude-mem` copies it in, and can undo it. See [Bring your claude-mem memory](import-claude-mem.md).
- **Your devices, no cloud memory service.** One of your machines holds the memory for the others over Tailscale. See [Central hub](central-hub.md). Session text still goes to the observer model you chose, unless that model runs on your machine.
- **It measures what recall changes.** On Claude Code, the opt-in impact test holds memory back from about 1 prompt in 10 and compares. See [Recall and dashboard](recall-and-dashboard.md#the-impact-test-opt-in).

## Sources

1. [claude-mem README](https://github.com/thedotmack/claude-mem), read 2026-12-26.
2. [claude-mem pricing](https://cmem.ai/pricing), read 2026-12-26.
3. [claude-mem database docs](https://docs.claude-mem.ai/architecture/database), read 2026-12-26.
4. [basic-memory README](https://github.com/basicmachines-co/basic-memory), read 2026-12-26.
5. [Basic Memory pricing](https://basicmemory.com/pricing), read 2026-12-26.
6. [mem0 README](https://github.com/mem0ai/mem0), read 2026-12-26.
7. [Mem0 pricing](https://mem0.ai/pricing), read 2026-12-26.
8. [Mem0 open-source overview](https://docs.mem0.ai/open-source/overview), read 2026-12-26.
9. [Mem0 for Claude Code](https://docs.mem0.ai/integrations/claude-code), read 2026-12-26.
10. [Mem0 for Codex](https://docs.mem0.ai/integrations/codex), read 2026-12-26.
11. [Mem0 add operation](https://docs.mem0.ai/core-concepts/memory-operations/add), read 2026-12-26.
12. [Claude Code memory docs](https://code.claude.com/docs/en/memory), read 2026-12-26.
13. [Codex memories docs](https://learn.chatgpt.com/docs/customization/memories), read 2026-12-26.
14. [Copilot Memory docs](https://docs.github.com/en/copilot/concepts/prompting-and-context/copilot-memory), read 2026-12-26.
15. [Basic Memory security](https://basicmemory.com/security), read 2026-12-26.

[Back to the README](../README.md)
