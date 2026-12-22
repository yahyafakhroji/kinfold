---
"kinfold": patch
---

On macOS, Kinfold's keychain items (the database key, the HMAC keys and your provider keys) can now be read without a password only by the installed Kinfold program. Before, any program running as you could print them with `security find-generic-password -w`; now macOS asks for your login password first. `kinfold install` and `kinfold update` move your existing items for you, and `kinfold status` shows how many are locked.

Because macOS treats each release as a new program, `kinfold update` now asks for your password once for each keychain item (choose Always Allow) before it changes anything; cancel any of them and the installed version stays as it was. Patch releases no longer install themselves on a Mac with locked items: `kinfold status`, the dashboard and the session notice say to run `kinfold update` in a terminal. A Kinfold keychain dialog at any other time should be denied, and `kinfold status` warns when the program changed outside `kinfold update`.

After this update, restart any agent session that was already open. Until then its memory search finds nothing, and macOS may show a keychain dialog for `security`; click Deny. `kinfold install` says so when it moves your items, and each agent shows it once at the start of its next session.

`kinfold key show-recovery`, `key recover`, `encrypt`, `decrypt` and `rekey` now ask macOS to confirm it is you (Touch ID or your password) before they show or change the key, and refuse over ssh.

Also: macOS release programs run with the hardened runtime, so other code cannot be injected into them with `DYLD_INSERT_LIBRARIES`, and Kinfold refuses a database library in `~/.kinfold/lib` that does not match the one it shipped with.
