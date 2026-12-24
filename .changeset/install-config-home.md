---
"kinfold": patch
---

BREAKING: With `XDG_CONFIG_HOME` set, `kinfold install` now sets up OpenCode, Kilo Code, Devin and Zed in that folder, where they read their config. It used to write to `~/.config`, so Kinfold looked wired and captured nothing.

- This applies to OpenCode and Kilo Code on every system, Devin on macOS and Linux, and Zed on Linux.
- Run `kinfold install` again if you set the variable. `kinfold uninstall` clears both folders.
