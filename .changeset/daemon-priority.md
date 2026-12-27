---
"kinfold": patch
---

The daemon answers on time when the computer is busy. On macOS and Windows it ran as background work, so the system held back its CPU and disk whenever other programs were busy, and steps that take milliseconds could hold up hooks, search and the dashboard for seconds. It now runs at the same priority as an ordinary app. `kinfold update` rewrites the LaunchAgent or scheduled task and restarts the daemon. Linux was not affected.
