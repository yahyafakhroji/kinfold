---
"kinfold": minor
---

Kinfold now supports Grok CLI, the `grok` terminal program, as its 23rd agent. `kinfold install` finds it, records its sessions and adds memory search. Grok drops what hooks print, so memory reaches it when it searches, not by itself.

Subagents' own work is not recorded, and on Windows Grok CLI gets search only. This is built from Grok's docs and public source, and not yet checked against a live run.

Grok also runs the hooks you set up for Claude Code, but without their arguments, so each of Kinfold's started the installer. Under Grok they now do nothing.
