---
"kinfold": patch
---

BREAKING: `kinfold install` and `kinfold uninstall` skip an agent whose config they cannot read, name the file and the reason, and finish the rest. One settings file with a comment or a typo used to end the whole install with an error.

- This covers Claude Code, Codex, Cursor and OpenCode. The other agents already worked this way.
- A script that relied on the failed exit code should look for the skipped line in the output.
- A config that is a link, as in a dotfiles folder, stays a link, and Kinfold changes the file it leads to. Install used to put a plain file in place of the link.
- `kinfold uninstall` gives these agents their file back byte for byte when nothing in it changed since the first install, and removes a `hooks.json` that Kinfold made, unless a later install had to rewrite it; that one stays with Kinfold's entries taken out.
