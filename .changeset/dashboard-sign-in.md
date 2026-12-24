---
"kinfold": patch
---

BREAKING: The dashboard signs out open tabs once with this update, and its session cookie alone no longer reads or changes anything. Run `kinfold dashboard` again to sign in.

- The page now also sends a key that only its own address can read. Kinfold refuses the cookie without it, so another page or program on this computer cannot use the cookie.
- Reloads, more tabs, `kinfold dashboard --print` links and later updates keep you signed in as before.
- If your browser blocks site data for `127.0.0.1`, allow it. The sign-in page tells you when that is the reason.
- A script that signs in with a `--print` link must send the `pageKey` from the sign-in answer as the `X-SAM-Request` header. That answer is now status 200 with a body, where it was 204.
- Downloads of a backup or the daemon log from the dashboard now start with a link that works once, and the page says why when one cannot start. `kinfold backup` is unchanged.
