---
description: Set up Kinfold, a shared memory for your coding agents. Shows what the installer would change, then gives you the command to run.
disable-model-invocation: true
---

Kinfold keeps one encrypted memory on this machine and shares it between coding agents. This plugin holds no hooks and no search server. The `kinfold` installer sets those up, for Claude Code and for the other agents it finds.

1. Run `npx -y kinfold@0.7.5 install --dry-run --yes`. It lists each change the installer would make with its default answers, and makes none.
2. Show the user that list as it was printed.
3. Give the user this command to run in their own terminal: `npx -y kinfold@0.7.5 install`. Do not run it yourself, even if asked, and never add `--yes` to it. The installer asks which agents to wire and which model writes the summaries, so the user can change any default from the list. It also prints a recovery code for the encrypted store that only the user should see.
4. When the user says the install is done, run `~/.kinfold/bin/kinfold status --plain` and report what it prints. If they chose another memory folder, the program is in that folder's `bin`.

If npm answers that version 0.7.5 does not exist, a release is still being published. Ask the user to try again later.

To remove Kinfold later, the user runs `kinfold uninstall --dry-run`, then `kinfold uninstall`. Their memory stays in `~/.kinfold` until they delete it.
