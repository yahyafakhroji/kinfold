---
"kinfold": patch
---

`kinfold install` now asks "Summaries for <Agent>:" for each agent and offers Default, Save and Off. Default writes memories after every turn and makes about one model call a minute while you work. Save writes one summary when the session ends, which makes the fewest calls. Off captures sessions without summaries, makes no model calls and keeps the saved provider and model, so switching back restores them. Before this, the choice was only on or off.

Save costs timing: memories arrive after the session ends, which for OpenCode is about 30 minutes after you stop, because OpenCode sends no end-of-session signal. A long Save session is summarized in batches of 50 events until nothing is left.

The new flag `--observer-mode <host>=default|save|off` sets the mode for one agent. `--observer <host>=off` still works and means Off. With `--yes` and no flag, an agent keeps its saved mode, and a new agent gets Default.

The dashboard's Agents and summaries section has a Default, Save and Off toggle for each agent, and the closed cards show the current mode. `kinfold status` prints "save mode" next to an agent set to Save.

Also: a hub or device on an older Kinfold that saves observer settings without a schedule no longer resets a Save agent to Default; an agent with an invalid observer setup is still reported and skipped as before.
