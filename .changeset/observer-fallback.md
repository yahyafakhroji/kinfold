---
"kinfold": patch
---

`kinfold install` now asks what an agent does when its model is out of usage: "Waits for the reset", a local model, an OpenRouter free model or another model. A fallback writes the agent's summaries while the main model reports a usage limit; a login, key or timeout problem does not start it. Install skips the question for an agent that is off or whose main model runs on this machine. No agent gets a fallback unless you pick one, and `--yes` alone never adds one. It has to use a different service from the main model, Kinfold saves an event's last try for the main model, and a hosted fallback receives your session text.

The new flags `--observer-fallback <host>=<provider>:<model>|local:<model>|openrouter-free:<id>|none` and `--observer-fallback-endpoint <url>` set it without the question, for example `--observer-fallback claude-code=local:qwen2.5:7b`.

The dashboard's Agents and summaries section has a "When this model is out of usage" choice, with a button to test the fallback. It is hidden for an agent that is off, and for one whose main model runs on this machine until it has a fallback.

`kinfold status` names each agent's fallback, and while summaries are going to it, prints an "observer fallback in use" line with the next time Kinfold tries the main model.

API observers that answer 429 or 402 now count as out of usage, so their events wait and are summarised later. Before this, Kinfold counted each answer as a failed try and gave up on the events after 3.
