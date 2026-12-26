---
"kinfold": patch
---

Kinfold's search server is now listed in the MCP Registry as `io.github.yahyafakhroji/kinfold`, and each release updates the entry. It adds the search tools only, so run `npx kinfold install` first. An agent that already has Kinfold's search tools from `kinfold install` does not need it.

`npx kinfold mcp` now starts the installed program when there is one. Before, on a Mac with an encrypted store, it could not read the store and answered "No memory yet".

Also: on a machine without Kinfold, or where the installed program is damaged and the memory cannot be read, the search tools say so and give the install command instead of "No memory yet".
