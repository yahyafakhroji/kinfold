---
"kinfold": minor
---

Codex and Cursor can now search your memory. `kinfold install` adds the Kinfold search server to Codex's `config.toml` and Cursor's `mcp.json`, and an existing install gets it on the next `kinfold install` or `kinfold update`.

- The agent table and `kinfold status` said both could search, but install had wired only their hooks.
- Your other servers, settings and comments stay as they are, and uninstall takes out only the Kinfold entry.
- When Kinfold cannot edit the file safely, such as a `config.toml` with inline tables, install leaves it alone and prints the lines to add.
