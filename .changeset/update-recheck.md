---
"kinfold": patch
---

`kinfold update` checks the downloaded program a second time, right before it installs it. An update can wait up to 30 minutes for your agents to go quiet, and a file that changed during that wait is now refused with nothing changed.

An update that waited so long that another update took its place now stops instead of installing over it.

Also: `kinfold update` removes the partial program copy that a killed install left in the `bin` folder; npm packages are built only from programs that match the checksums on the GitHub Release.
