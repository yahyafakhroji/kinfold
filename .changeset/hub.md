---
"kinfold": patch
---

BREAKING: `kinfold central remove <name>` removes nothing when two paired devices share that name. It lists their ids and exits 1, so you can remove the right one by id. Before, it removed whichever had paired first.

`kinfold purge` and `kinfold findings --purge` print one more line when they are done, naming what they do not reach: backups you made, and the store a restore replaced (`memory.db.kinfold-replaced`). A purge now also deletes any copy of a purged event that the capture spool had set aside, and so does retention once the event's text expires.
