---
"kinfold": patch
---

A very long prompt with many unclosed tags no longer holds up the daemon. A 400 KB prompt of that kind took 1.6 to 7.6 seconds to read, and one pattern took minutes.

- The first event from a large repository no longer makes every other request wait while git walks its history. The daemon looks for the first commit in the background.
- On a device connected to a hub, time a request spent waiting on the device now counts toward the prompt's time limit. When too little is left, the device does not ask, so the hub no longer records memory as shown that your agent never received.
- `kinfold install` finishes when your shell's startup file is a link into a folder you cannot write, as with Nix. It names the file and prints the line to add. Before, the install stopped there.

Also: the dashboard's Activity page no longer blames an observer's settings when its installed version did not pass Kinfold's checks.
