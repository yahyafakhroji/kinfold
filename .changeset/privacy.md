---
"kinfold": patch
---

BREAKING: Redaction catches more secrets, and text inside `<private>` tags no longer reaches recall. After you update, the daemon rechecks what is stored under the new rules, so `kinfold findings` may list new entries.

Nothing stored is changed until you run `kinfold findings --redact <id>` or `--purge <id>`.

- Quoted passwords are redacted up to the closing quote, spaces included, also in JSON held inside a JSON string. Before, only the first word went, or nothing when that word was short. A quoted text of more than eight words counts as a sentence and is treated as before.
- A URL password that contains `@` is redacted whole.
- Stripe live keys, GitLab tokens and npm tokens are redacted wherever they appear, and Azure keys after `AccountKey=`. Before, they were stored unless a word such as `secret` or `token` stood beside them.
- Recall no longer matches on words inside `<private>...</private>`. They stay out of `kinfold watch --debug` and are not sent to OpenRouter when you use it as the embedder. An opening tag with no closing one is still kept as typed.

Also: large text full of unclosed `<private>` tags or private key headers no longer slows the capture hook until the agent stops it and the event is lost.
