---
"kinfold": patch
---

The impact test gives a clearer answer to whether memory saves tokens:

- It now notes whether there was memory to give for each prompt, and compares only those turns once it has 30 of each kind. Until then it compares every turn, as before, and the Impact page shows how far it is.
- It leaves out turns in Claude Code's own settings folder, where a plugin works rather than you. Sessions there no longer show a "tokens saved" figure.
- The Impact page shows the result for each project that has enough turns of its own.
