---
"kinfold": patch
---

`kinfold key resume` now recovers from three interrupted runs it used to refuse, and `kinfold encrypt`, `rekey` and `restore` no longer remove a database key they did not write.

- `kinfold key resume` finishes a `rekey` or `decrypt` that stopped while it was replacing or deleting the old key. It also clears a run that was killed while it copied `memory.db`, once it has checked that the store is untouched. Before, it refused, and every other key command sent you back to it.
- `kinfold encrypt`, `decrypt` and `rekey` look at the store again after you answer their prompts. If another run changed the store meanwhile, they stop and leave its key alone.
- A restore that gives up over an unencrypted store keeps `db-key-replaced`, the key of a store an earlier restore set aside.
- Before a conversion or a restore changes anything, its journal and safety copy are synced to disk, so a power loss leaves `kinfold key resume` what it needs.

Also: the daemon at start, and `kinfold key resume`, remove the copy of a backup that a killed restore left in the data folder; on Linux, storing a key removes temporary key files left by killed runs; and a restore from the dashboard is refused while `kinfold restore` runs from the command line.
