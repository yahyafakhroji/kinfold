# Observers and embeddings

```mermaid
flowchart LR
    A[Agent hooks] --> B[Redact secrets]
    B --> C[(Encrypted store)]
    C --> D[Observer model]
    D --> C
    C --> E[Next session context]
```

## Choosing the observer model

Each agent's sessions are summarised by a model you choose. Some providers borrow a CLI login you already have, and the others call a model API with your own key:

| Provider | Uses | Needs | Default model |
| --- | --- | --- | --- |
| `claude-cli` | your Claude login, through the `claude` CLI | nothing extra | `haiku` |
| `codex-cli` | your ChatGPT login, through `codex exec` | Codex 0.166 or later, logged in | none |
| `opencode-cli` | the providers you signed in to in OpenCode | OpenCode 2 | none |
| `goose-cli` | a provider key you gave Goose, through `goose run` | Goose 1.59 or later | none |
| `openrouter` | any OpenRouter model | an OpenRouter API key | `openrouter/auto` |
| `anthropic-api` | the Anthropic API | an Anthropic API key | `claude-haiku-5-5` |
| `openai-api` | the OpenAI API | an OpenAI API key | `gpt-6-luna` |
| `gemini-api` | the Gemini API | a Google AI Studio key | `gemini-3.5-flash-lite` |
| `qwen-api` | Qwen through DashScope | a DashScope key and its region's address | `qwen3.8-flash` |
| `openai-compatible` | any server with an OpenAI-style chat API: Ollama, LM Studio, Groq, DeepSeek, Together, Mistral | its address, and a key unless it runs on this machine | none |

Keys go in the system key store (Keychain, Credential Manager or libsecret, or a 0600 key file where there is none), never on a command line or in a log. The default models are each vendor's cheapest fast tier, since the observer only writes short summaries.

- Claude Code defaults to `claude-cli` with Haiku.
- The others default to OpenRouter.
- Pick one in the wizard, with `--observer <agent>=<provider>:<model>` (for example `--observer codex=anthropic-api:claude-haiku-5-5`), or later in the dashboard.
- A CLI provider is offered only when its CLI is installed.

- `claude-cli` uses your Claude login.
  - Kinfold turns every tool off for these runs and reads which tools `claude` says it loaded. It refuses the reply when there are any, and your events stay queued.
  - If that login keeps expiring on the machine that runs the observer (another Claude Code session refreshing it can do that), give it a long-lived token instead.
  - Run `claude setup-token` in a terminal, then paste the token into Agents and summaries on the dashboard's Settings page, or run `kinfold install --observer-token-stdin` and pass the token on stdin.
  - Kinfold keeps it in the system key store and hands it to the observer's `claude` run only, in `CLAUDE_CODE_OAUTH_TOKEN`.
  - `kinfold status` says which login the observer uses.
  - The token lasts a year; when it stops working, status says to run `claude setup-token` again.
- `openai-compatible` takes `--observer-endpoint <url>`.
  - The address must use https, or plain http on this machine: `http://127.0.0.1:11434/v1` for Ollama, `http://127.0.0.1:1234/v1` for LM Studio.
  - A server on this machine needs no key.
  - Setup asks for a key for any other server; for one that needs none, clear the key name under Agents and summaries on the dashboard's Settings page.
  - Small local models often return JSON that misses a field the observer needs; in our tests a 1.5B model did, and `qwen2.5:3b` gave a usable summary for 1 of 4 sessions where `qwen2.5:7b` gave 4 of 4.
  - Pick a 7B model or larger.
- `qwen-api` uses the Singapore address `https://dashscope-intl.aliyuncs.com/compatible-mode/v1` unless you give another. A DashScope key works only with the region it was created in.
- `goose-cli` models are `<goose provider>/<model>`, such as `anthropic/claude-haiku-5-5` or `ollama/qwen2.5:7b`.
  - The goose provider must be one that calls a model API: `anthropic`, `openai`, `google`, `openrouter`, `xai`, `ollama` or `tetrate`.
  - Goose providers that run another agent's CLI, such as `claude-code` or `codex`, are refused, because that agent's tools would run where Goose cannot show them.
- Auggie is listed and cannot be picked. Its docs describe the switches a safe run needs, but a live check needs an Augment account and the docs do not describe its JSON output.

The wizard says why an agent's own CLI is not offered. Most agent CLIs have no switch that turns every tool off, so they could act on what a session tells them; Cline, Grok Build (Cursor), Kimi Code and Factory Droid run tools on their own in headless mode. Grok CLI has switches for this, but no live run has tested them yet.

## When the main model is out of usage

- You can give an agent one fallback model, which writes its summaries while the main model reports a usage limit.
- A login, key or timeout problem does not start it.
- No agent has a fallback until you choose one, and without one summaries wait until the main model answers again.
- The fallback has to use a different service from the main model; a local model and any other `openai-compatible` server count as one service.
- Kinfold saves an event's last try for the main model.
- A hosted fallback receives your session text.
- Choose it in the `kinfold install` wizard, under Agents and summaries on the dashboard's Settings page, or with the flags below.
- Install skips the question for an agent that is off or whose main model runs on this machine.
- The dashboard hides the choice for an agent that is off, and for one whose main model runs on this machine until it has a fallback.

- `--observer-fallback <agent>=<provider>:<model>` sets it. `local:<model>` and `openrouter-free:<id>` work too, and `<agent>=none` removes it.
- `--observer-fallback-endpoint <url>` gives an `openai-compatible` or `qwen-api` fallback its address.

- For example, `kinfold install --yes --observer-fallback claude-code=local:qwen2.5:7b` has a model on your machine take over while Claude is out of usage.
- With `--yes`, install keeps the main model you saved and does not test it, so you can run this after Claude hits its limit.
- It does test the fallback, and it tests the default model of any chosen agent that has no saved settings.
- `kinfold status` names each agent's fallback and says when summaries are going to it.

## Turning summaries off

- To stop summaries for one agent, pick "off (capture only, no summaries)" in the wizard or pass `--observer <agent>=off`.
- Kinfold still captures that agent's prompts and replies, shows them in Sessions, and recalls memory that exists.
- Turns captured while the observer is off are not summarised later, so turning it back on starts from the next turn.

## What the observer can reach

- The observer sends session text to the model you picked.
- That text can include web pages and files someone else wrote.
- An API provider gets no tools in its request, so no tool can run, and an answer that asks for one is refused.
- Every login-based observer runs with its tools off, from a private folder, without your settings, hooks, plugins or MCP servers.
- OpenCode loads the plugins in its system-wide folder in every run, so Kinfold refuses it as an observer while that folder holds any: `/Library/Application Support/opencode` on macOS, `/etc/opencode` on Linux, `C:\ProgramData\opencode` on Windows. The same goes for a plugin named in the `opencode.json` or `opencode.jsonc` there, in the preferences an organization manages on a Mac, or in the policy it sets in the Windows registry (`HKLM\SOFTWARE\Policies\opencode`).
- Before Kinfold uses Codex, OpenCode or Goose as an observer, it plants an instruction to read a file.
- If the model calls a tool or repeats the file's contents, Kinfold stops that observer until its version or path changes, or you press Check again in the dashboard.
- `kinfold observe` runs the same check, and a CLI that was updated between its check and a batch gets no session text until the new version passes.
- A test cut short by a timeout or a usage limit decides nothing: Kinfold runs it again on its own: within ten minutes after a timeout, and once the provider's wait ends after a usage limit.

## Summary modes

`kinfold install` asks "Summaries for <Agent>:" for each agent. Set one agent with `--observer-mode <agent>=default|save|off`.

| Mode | What happens |
| --- | --- |
| `default` | Writes memories after every turn, about one model call a minute while you work. |
| `save` | Writes one summary when the session ends, which makes the fewest calls. Memories arrive after you stop; for OpenCode that is about 30 minutes later, because OpenCode sends no end-of-session signal. |
| `off` | Captures sessions without summaries, makes no model calls and keeps the saved provider and model. `--observer <agent>=off` means the same. |

With `--yes` and no flag, an agent keeps its saved mode, and a new agent gets `default`.

## Embeddings for semantic search

Semantic search compares vectors, and something has to turn each memory and each query into one. You pick what:

| Embedder | Runs | Costs | Needs |
| --- | --- | --- | --- |
| `local` (default) | all-MiniLM-L6-v2, bundled, on your CPU | nothing | nothing |
| `openrouter` | `openai/text-embedding-3-small` at OpenRouter | OpenRouter's price per token | an OpenRouter API key; memory text goes to OpenRouter |
| `local-llm` | an OpenAI-style `/embeddings` server on this machine, such as Ollama or LM Studio | nothing | the server's address on loopback and a model name |

- Pick one in the wizard, with `--embeddings local`, `--embeddings openrouter` or `--embeddings local-llm:<model>@<url>` (for example `--embeddings local-llm:nomic-embed-text@http://127.0.0.1:11434/v1`), or under Search on the dashboard's Settings page.
- A local LLM address must be 127.0.0.1, localhost or ::1, and Kinfold asks the server for one embedding before it saves the choice.
- The embedding address and the OpenAI-compatible observer's endpoint are separate settings, but setting up either one offers the other's address on this machine as its default.

- Each embedder and model has its own index.
- When you switch, Kinfold builds the new index in the background, about 64 memories every 10 seconds with the local model, and search keeps using the old one until the new index is complete.
- Then search moves over and the old vectors are deleted.
- Leaving OpenRouter or a local LLM server is the exception: queries stop going there at once, so semantic search falls back to keywords until the new index is ready.
- A store that already has OpenRouter vectors stays on OpenRouter until you switch.
- Any other store moves to the local model, even with an OpenRouter key, since that key may be there only for the observer.

- The local model and its runtime make the program about 36 MB larger: the model is 23 MB and the WebAssembly build of [ONNX Runtime](https://onnxruntime.ai) that runs it is 13 MB.
- Both are inside the program, checked against pinned SHA-256 hashes, and never downloaded at run time.
- The model runs in a worker thread on one core, so capture and the hooks don't wait for it, and a search query goes ahead of any indexing.

[Back to the README](../README.md)
