---
"kinfold": patch
---

`kinfold purge` now also deletes captured events that Kinfold had set aside and never stored, when you purge their session, project, agent or dates. Before, you had to delete those files by hand.

If an earlier version redacted only the first word of a quoted passphrase, `kinfold findings` now lists the words it left. Nothing stored changes until you run `kinfold findings --redact <id>` or `--purge <id>`.
