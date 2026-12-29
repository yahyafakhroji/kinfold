---
"kinfold": patch
---

On a Mac, `kinfold key show-recovery` now says that it is waiting for your approval in a dialog, which may be on another screen. Before, it printed nothing and looked stuck.

`kinfold key recover`, `encrypt`, `decrypt` and `rekey` ask for the same approval and say so too. The line goes to stderr, apart from the command's output.
