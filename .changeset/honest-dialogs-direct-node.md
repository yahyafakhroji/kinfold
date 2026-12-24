---
"kinfold": patch
---

`kinfold update` on a Mac now says that macOS asks for your password at least once for each of Kinfold's keychain items, and may ask again while the new version locks them. It used to say one dialog for each item, so the later ones looked wrong.

When `HTTP_PROXY` is set and an agent runs Kinfold's plugin in Node with `NODE_USE_ENV_PROXY=1`, the plugin no longer sends your prompt and the daemon's token through that proxy. It skips the request and says to add `127.0.0.1` to `NO_PROXY`.

Also: Kinfold run from source stops at the start when `HTTP_PROXY` is set and the installed Bun is older than 1.4.4, which would send its requests through the proxy.
