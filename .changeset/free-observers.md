---
"kinfold": patch
---

`kinfold install` now starts its summary model list with a Free group: "Local model (Ollama)" and "OpenRouter free model", above "Your plans and keys". The Local row says how many models are installed, or that Ollama was not found or has no chat models. Picking it lists the installed models with their sizes and suggests a 7B one when you have it, since smaller models often return summaries Kinfold cannot use. Picking OpenRouter free lists the current `:free` models and asks for your OpenRouter key only when none is stored. Before this, every choice needed a paid plan or key.

Local keeps session text on your machine. OpenRouter free sends it to OpenRouter, and free models may log it, so the list says so next to the choice.

The plain prompt and the `--observer` flag accept `local:<model>` and `openrouter-free:<id>`, for example `--observer claude-code=local:qwen2.5:7b`. `kinfold status` names these choices for each agent.

The dashboard's Agents and summaries section has the same Free group in its model service list, with the model lists and the same notes.

Nothing changes for an agent unless you pick one of these. `--yes` never does.
