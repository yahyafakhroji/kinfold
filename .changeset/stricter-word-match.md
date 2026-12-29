---
"kinfold": patch
---

Prompts get fewer memories that don't help. A memory whose meaning is far from your prompt now needs three words in common with it instead of two. On Kinfold's own recall test, 57% of the memories given now help (38% before), and a prompt nothing would help gets nothing.

The cost is a few helpful memories: 52% of them are given, down from 56%. Agents can still search for the rest. Nothing changes when meaning search is off or answers too late. `kinfold watch --debug` says when a memory was left out by this rule.
