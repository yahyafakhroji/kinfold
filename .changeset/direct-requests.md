---
"kinfold": patch
---

With `HTTP_PROXY` set, Kinfold no longer sends requests for its own daemon, for the hub or for a local model server through the proxy.

Before, the proxy received those requests, with the daemon's token and the text of your prompts in them, and recall stopped working because the daemon was never asked. If your proxy keeps logs, treat them as holding prompts. Requests to the internet, such as the update check and OpenRouter, still use the proxy.

Also: in an OpenCode or Kilo built on a Bun older than 1.4.4, which cannot go around a proxy, Kinfold shows no recall while `HTTP_PROXY` is set, unless `NO_PROXY` lists `127.0.0.1` (`no_proxy` too, if you set both).
