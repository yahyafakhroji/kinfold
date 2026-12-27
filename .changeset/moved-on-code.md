---
"kinfold": minor
---

Recalled memory now says when the code has moved on. A memory whose files were all deleted since reads `(its files were deleted)` and ranks below your other lasting memory at session start. A memory that names a function, constant, flag or type that has left the code reads `(no longer in the code: oldName)`.

Kinfold checks this against the project's git history in the background. Renamed files are followed, and nothing is hidden or deleted. The search tools show the same notes, and `get_observations` lists the files that were renamed or deleted.
