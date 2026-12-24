---
"kinfold": patch
---

`kinfold update` checks the downloaded program a second time, right before it installs it. An update can wait up to 30 minutes for your agents to go quiet, and a file that changed during that wait is now refused with nothing changed.

An update that another one replaced while it waited now stops instead of installing over it, and so does one that waited longer than 45 minutes, for example at a keychain question. `kinfold restore` stops the same way when the recovery code takes that long.

Also: `kinfold update` removes the partial program copy that a killed install left in the `bin` folder; npm packages are built only from programs that match the checksums on the GitHub Release.
