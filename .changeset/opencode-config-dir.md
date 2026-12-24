---
"kinfold": patch
---

BREAKING: With `OPENCODE_CONFIG_DIR` set, `kinfold install` now sets up OpenCode in that folder, the only one OpenCode 2 then reads. It used to write to `~/.config/opencode`, so Kinfold looked wired and captured nothing.

- Run `kinfold install` again if you set the variable. `kinfold uninstall` clears that folder and the usual ones.
- Kinfold also refuses OpenCode as an observer when the computer's system-wide OpenCode config, or the preferences an organization manages on a Mac, names a plugin. Before, it looked only for plugin files.
