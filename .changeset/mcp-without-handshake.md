---
"kinfold": minor
---

Agents that have moved to MCP 2026-07-28 can search Kinfold's memory without falling back to an older version. That version drops the opening handshake, and `kinfold mcp` spoke only versions that need one.

Older agents keep working as before. `kinfold mcp` answers both kinds, and now also accepts MCP 2025-11-25. Before, 2025-06-18 was the newest.
