# Security and backups

## Security

- **Encrypted at rest.** The store is encrypted with [SQLite3 Multiple Ciphers](https://github.com/utelle/SQLite3MultipleCiphers). The key lives in the macOS Keychain, Windows Credential Manager or libsecret on Linux. On Linux without a working libsecret, Kinfold keeps it in a 0600 file under the XDG config folder, outside the memory folder, so copying or syncing that folder never carries the database key.
- **A recovery code.** Encrypting a store prints a recovery code. It restores the key on another machine, or if the key store loses it. `kinfold key show-recovery` prints it again, `rekey` changes the key and issues a new code, and `decrypt` goes back to plaintext.
- **Keychain items only Kinfold reads (macOS).** The installed program writes its Keychain items so that only that program reads them without a dialog; any other program, the `security` tool included, gets the macOS password dialog.
  - Each new release is a new program to macOS, so `kinfold update` asks for your login password at least once per item before it replaces anything, and may ask again while the new version locks the items. Choose Always Allow each time. Patch releases wait for you to run it in a terminal.
  - A Kinfold keychain dialog at any other time should be denied, and `kinfold status` warns when the program changed outside `kinfold update`.
  - After the update that first locks the items, restart any agent session that was already open: until then its memory search finds nothing.
  - Another copy of Kinfold, such as one `npx` runs, cannot read an encrypted store. When an agent starts the search server from such a copy, the copy starts the installed program in its place.
  - `kinfold key show-recovery`, `key recover`, `encrypt`, `decrypt` and `rekey` ask macOS to confirm it is you (Touch ID or your password) first. The terminal says so while it waits, since the dialog can open on another screen.
- **Redaction before storage.** API keys, tokens, private keys and similar secrets become typed markers before an event is written. Each marker carries a short reference derived from an HMAC of the value, so two mentions of one secret match without the secret being stored. The same rules run over what the observer model writes before it becomes a memory. Redacting an observation later also drops the vector embedded from its old text.
  - The keys behind those references are files in the memory folder (`hmac.d/`, or `hmac.key` on an install with no master key in the key store), because the capture hook has no time for a key store lookup.
  - Someone with a copy of that folder can test guesses against any reference they can read, so a weak password could be found. Random API keys and tokens are too long to guess.
  - An encrypted store hides its references. Capture files still waiting in `spool/`, and those set aside in its quarantine, are not encrypted.
  - To save or move your memory, use `kinfold backup`, which leaves these keys out, instead of copying or syncing `~/.kinfold`.
  - A quoted value after a name such as `password` or `token` is redacted up to its closing quote, unless it runs past eight words and reads as a sentence.
  - Text you put between `<private>` and `</private>` in a prompt is left out of the store and of recall. An opening tag with no closing one has no effect.
  - When an update widens the rules, the daemon rechecks stored rows and lists what it finds in `kinfold findings`. Nothing is rewritten until you redact or purge it there. Known key formats come first, and `kinfold findings --type github_token` lists one type.
- **Loopback only.** The daemon listens on 127.0.0.1. Every route except `/health` needs its token, and a Host check blocks DNS rebinding. A hub for [central memory](central-hub.md) also listens on its Tailscale address, where only paired devices of your own Tailscale user get an answer.
- **No elevation.** Install, update and uninstall run as you.
- **Two runtime dependencies.** The program bundles [`@clack/prompts`](https://github.com/bombshell-dev/clack) to draw the CLI's output on a terminal, and [`onnxruntime-web`](https://www.npmjs.com/package/onnxruntime-web) to run the local embedding model.
  - Both are pinned to an exact version.
  - The hook, the MCP server and the daemon do not load clack, and a test enforces that.
  - Only the daemon's embedding worker loads ONNX Runtime.
- **Checked downloads.** The curl and PowerShell installers, `kinfold install` and `kinfold update` refuse a program whose SHA-256 doesn't match the release's `SHA256SUMS`. `kinfold install` and `kinfold update` also check that the list was signed for that version with the release key, whose public half is built into the program. The curl and PowerShell installers are downloaded from the same release and can't check that for you, so a first install relies on GitHub. The npm packages carry the same programs, published from CI with [npm provenance](https://docs.npmjs.com/generating-provenance-statements).

What leaves your machine: session text goes to the observer model you chose (nothing leaves when that model runs on this machine), and observation text goes to OpenRouter for embeddings only if you choose OpenRouter as the embedder. The local model and a local LLM server keep it on this machine. A device joined to a [hub](central-hub.md) sends its captures there, after redaction. Unless you set [updates](updates.md) to `off`, the daemon also asks GitHub once a day for the latest release.

## Backup and restore

Before you reinstall your operating system or move to another machine, save the memory to a file:

```sh
kinfold key show-recovery     # write the recovery code down, away from this machine
kinfold backup ~/kinfold.kfb
```

The backup is a consistent copy of the store, taken while agents keep working. It stays encrypted with the store's own key, and the file holds no key, recovery code or token. Keep the recovery code somewhere else: restore needs it, and the reinstall wipes the key store that holds the key.

On the new system, install Kinfold, then restore:

```sh
kinfold install
kinfold restore ~/kinfold.kfb
```

![A terminal on one Mac showing the recovery code and writing a backup, then a second Mac restoring that file after the recovery code is entered](../assets/backup.gif)

- Restore asks for the recovery code and checks that it opens the backup before it changes anything.
- A wrong code, a damaged file or a backup from a newer Kinfold leaves the current memory as it was.
- An older backup is migrated forward.
- The daemon keeps running: it closes the store, swaps in the backup and opens it again.

- **The store that was there.** If it held no memory, as on a fresh install, it is removed. If it held memory, it is kept as `memory.db.kinfold-replaced` with its key under `db-key-replaced`, and `kinfold status` mentions it. Restore replaces the store. It does not merge two memories.
- **What a backup leaves out.** The OpenRouter key and any other observer key, which you enter again. The key behind redaction markers, so markers written after a restore don't match older markers for the same secret. Nothing old is lost. Records about the machine, such as the install channel and logs, also stay behind.
- **An unencrypted store** backs up and restores without a code. The file is then readable by anyone who has it.
- **Switching back.** `kinfold restore --undo` puts the kept store back in use, with no recovery code, and keeps the restored one in its place, so you can switch again. It refuses when nothing is kept, when the kept store's key doesn't open it, or while a backup or restore is running.
- **If a restore or a switch back is cut short,** `kinfold key resume` finishes it or puts things back as they were. A restore stopped before it changed anything can leave its copy of the backup in the data folder; the next daemon start or `kinfold key resume` removes it.
- **If the database key is gone as well** after an `encrypt`, `decrypt` or `rekey` that was cut short, run `kinfold key recover` with the recovery code. When the code opens the store, or the copy the run had made, Kinfold puts the key back and settles the run.

- The dashboard's Backup page downloads the same file and restores from one: choose the file, check its date and version, type the recovery code and confirm.
- When a store is kept, the page offers to switch back to it, with the date it was replaced.
- Once you have made a backup, `kinfold status` shows when.

[Back to the README](../README.md)
