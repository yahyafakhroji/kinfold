---
"kinfold": patch
---

BREAKING: Kinfold refuses OpenCode as an observer on Linux and Windows while the computer has system-wide OpenCode plugins. `kinfold observe` now runs the same safety check as the daemon before it uses a Codex, OpenCode or Goose login.

- Kinfold looks for those plugins in `/etc/opencode` on Linux and `%ProgramData%\opencode` on Windows. Remove them or pick another observer. macOS already had this check.
- When you update Codex, OpenCode or Goose, the observer waits until the new build passes the safety check. Your events stay queued, and a batch no longer runs on a build that Kinfold has not checked.
- With your Claude login as the observer, Kinfold now reads which tools each `claude` run loaded. It refuses the reply of a build that loaded any, although Kinfold turns them all off, and keeps your events queued.
- If the observer model repeats a secret in its reply, Kinfold replaces it with a marker before it stores the memory.
- Session text can no longer pass for the markers that separate the blocks of the observer's prompt.
- The next steps at the end of recalled memory now read "Unverified next steps, written by the observer model after the latest session". A script that looks for "Next steps from the latest session summary" needs the new text.

Also: the daemon stays responsive with thousands of events waiting for the observer. The first start after this update adds an index to the store, which can take about a second on a large one.
