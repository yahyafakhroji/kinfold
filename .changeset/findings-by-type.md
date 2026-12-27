---
"kinfold": minor
---

`kinfold findings` and the dashboard's Privacy settings list the most serious findings first: known key formats such as `github_token`, then values that only look random. Before, the newest came first, so a few real keys could sit behind thousands of guesses.

You can also list one type: `kinfold findings --type github_token`, or the new Type menu on the Privacy settings. Both say how many findings there are when the list is cut short.
