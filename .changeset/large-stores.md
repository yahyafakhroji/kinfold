---
"kinfold": patch
---

`kinfold backup` and `kinfold restore` work on large stores, and the check of older memory after an update to the secret rules no longer slows the daemon down.

`kinfold backup` failed on a store of about 1.9 GB with "a backup or restore is running", because the daemon dropped the connection after 30 quiet seconds, before the copy was ready. The daemon now keeps it open until the copy is made, for the dashboard's download too. `kinfold restore` also stopped waiting after 30 seconds, and now waits while the daemon checks a large backup.

When a release changes the secret rules, the daemon checks the memory it already holds, 100 rows every 10 seconds. For each 100 it read every row still waiting, which held up everything else for 2 to 10 seconds on a store of 950 MB. It now reads only the rows it is about to check, in 5 to 45 milliseconds.
