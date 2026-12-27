---
"kinfold": minor
---

You can pause Kinfold. `kinfold pause`, or the switch on the dashboard's Overview page, stops saving and recall on this computer until you run `kinfold resume`; `kinfold pause --for 2h` ends by itself. What you do while paused is never saved, even after you resume.

It works at once for every agent, also in open sessions and with the daemon stopped. `kinfold status` and the dashboard say it is paused and until when, and agents can still search when you ask them to.

Also: with central memory, a pause stops only the device you run it on.
