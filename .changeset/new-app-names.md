---
"kinfold": patch
---

`kinfold install` finds Cursor under its new name, the Grok Build app. It looked for `Cursor.app` only, so on a Mac with the renamed app and no `cursor` command it reported Cursor as not found.

Your memory and settings carry over, and `--hosts` still calls the agent `cursor`. `kinfold status`, the install wizard and the dashboard now show it as Grok Build (Cursor).
