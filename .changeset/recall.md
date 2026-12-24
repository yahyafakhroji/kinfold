---
"kinfold": patch
---

Memory is no longer lost to a session when the daemon was busy as your prompt arrived: if the answer came after the hook stopped waiting, that memory is offered again with your next prompt.

Before, the daemon counted only its own working time, so it could record memory as sent that your agent never received. `kinfold watch --debug` and the daemon log now show the whole wait for such an answer.

The installed hook starts faster: it no longer loads the SQLite and keychain code, which it never used. On one busy Apple-silicon Mac the median tool-call hook took 6 to 10 ms less.

The daemon checks a project's git remote in the background once it knows the project, so the first prompt after 5 idle minutes no longer waits for git. If you rename a remote, search and recall may use the old project name for one more request. After more than an hour of quiet the daemon asks git first, as before.

Also: `kinfold watch` and the OpenCode and Kilo toasts keep telling you about an update after you change an embedding setting or restore a backup; an update notice that came too late to be seen is shown again at the next session start.
