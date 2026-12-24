---
"kinfold": patch
---

BREAKING: Recalled memory now says `tool-backed` where it said `tool-verified`. The label means a tool's output was cited for the entry, and nobody checked the entry against that output.

- The `search` tool's `evidence` filter takes `tool-backed`, and still takes `tool-verified`. Stored memory does not change, and devices and hubs on different versions keep working together.
- On Windows, Kinfold also refuses OpenCode as an observer when the policy an organization sets in the registry names a plugin, since that plugin would run inside the observer.
