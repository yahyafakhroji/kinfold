---
"kinfold": patch
---

API keys and tokens at the start of a line are now redacted in structured tool results too, such as those from MCP tools. Kinfold missed them there and stored them as they were. Plain text results were not affected.

Keys right after a terminal colour code are caught as well. After the update, Kinfold rechecks the memory you already have. Run `kinfold findings` to see what it found, and redact or purge it there. If a real key shows up, replace it with a new one.
