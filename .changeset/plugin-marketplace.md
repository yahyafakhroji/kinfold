---
"kinfold": patch
---

You can now add Kinfold as a Claude Code plugin: `/plugin marketplace add yahyafakhroji/kinfold`, then `/plugin install kinfold@kinfold`. Its `/kinfold:setup` command shows what the installer would change and gives you the command to run.

The plugin holds no hooks and no search server, so `kinfold install` and `kinfold uninstall` work as before.

Also: the npm package has keywords, so npm search finds it.
