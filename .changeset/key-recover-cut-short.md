---
"kinfold": patch
---

`kinfold key recover` now works after an `encrypt`, `decrypt` or `rekey` that was cut short and left no database key behind. Before, it sent you to `kinfold key resume`, which could not finish without the key.

- Type the recovery code. When it opens the store, or the copy the run had made, Kinfold puts the key back and settles the run.
- `kinfold restore` and `kinfold restore --undo` stop with nothing changed when another command began changing the store a moment earlier. Before, they could write over that command's record of how to finish.
