---
"kinfold": minor
---

You can now write memories yourself. `kinfold remember "Deploys go through the staging branch"` saves one for the project of the folder you are in, and the dashboard's Memory page has an Add a memory button.

When a memory is wrong, `kinfold correct <id> "<what is true>"` or the Correct button in its panel replaces it with your version. The old one is kept, so `kinfold correct --undo <id>` brings it back.

Agents are given your memories before their own at session start, and nothing an agent saves later can replace one you wrote. Before, a later memory backed by a tool's output could.
