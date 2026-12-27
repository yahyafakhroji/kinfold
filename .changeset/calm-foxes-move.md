---
"kinfold": minor
---

Bring your claude-mem memory with you: `kinfold import claude-mem` copies it into Kinfold, next to the memory you already have.

It finds claude-mem's database, shows which project each part goes into, and asks before it changes anything. It backs up your memory first, takes secrets out of the text before storing it, and never changes claude-mem's database. When both tools recorded a session, Kinfold's memory of it stays.

- Run it again to add what claude-mem has recorded since. Nothing is added twice.
- `kinfold import claude-mem --undo` removes what was imported, and only that.
- `--plan <file>` and `--apply <file>` let you choose where each project goes.

Imported memories name claude-mem as their writer and carry the weakest evidence level, so they never replace what Kinfold saw for itself. `docs/import-claude-mem.md` has the details.

Also: when a `kinfold encrypt`, `decrypt`, `rekey` or import is killed and leaves the daemon stopped, `kinfold status` says so.
