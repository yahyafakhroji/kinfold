---
"kinfold": patch
---

The claude-cli observer now knows when your Claude plan is out of usage. Claude Code 2.1.341 says "You've hit your weekly limit · resets 3pm" and marks the run with a 429, and Kinfold used to read that as a broken `claude` command. `kinfold status` and the dashboard said "exit_nonzero ... check `claude` works in a terminal", and each failed try counted against the 3 tries a batch gets, so sessions lost their summaries while the limit lasted. The observer now reports it as a usage limit, keeps those events waiting without using up their tries, and picks them up again once the limit resets.
