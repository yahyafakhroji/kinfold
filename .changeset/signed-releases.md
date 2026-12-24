---
"kinfold": minor
---

Releases are signed, and `kinfold install` and `kinfold update` refuse one that isn't. The signature covers the version and the checksums, so a program replaced on GitHub, or an old release offered as a new one, stops the update with nothing changed.

The public key is built into the program, so the check starts with the first update after this one.

Also: a release has one more file, `SHA256SUMS.sig`.
