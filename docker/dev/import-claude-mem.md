# Importing the claude-mem history (the real run)

`kinfold import claude-mem` lives on the branch `feat/import-claude-mem` and
is never merged or released. This runbook takes the history in
`~/.claude-mem/claude-mem.db` into this Mac's Kinfold hub, which is emptied
first, so recall holds only claude-mem's memory. Every step was tried in the
dev sandbox on a copy of the real file first; the numbers below come from
that try (2026-12-10).

Close every coding agent before you start: a hook that fires between the
emptying and the import puts a captured session in the store, and the
import then refuses to run.

## 1. Get the installed Kinfold to 0.6.2

The import is built from the branch, whose store schema is 0.6.2's (20). An
older installed Kinfold would run its own schema against the imported store.

```sh
kinfold --version          # 0.6.0-beta.2 on this Mac before the run
kinfold update
kinfold --version          # must print 0.6.2
kinfold status             # daemon /health: up ... schema 20
```

## 2. Build the import program from the branch

In a checkout of `feat/import-claude-mem`, with the Bun from `.bun-version`:

```sh
git switch feat/import-claude-mem
bun install --frozen-lockfile
bun tools/build-sqlite3mc.ts
bun tools/fetch-vec0.ts
bun tools/fetch-model.ts
bun tools/build-release.ts darwin-arm64 0.6.2+claude-mem-import
git diff --exit-code -- src/system/version.ts src/system/runtime/embedded.generated.ts
dist/kinfold-darwin-arm64 --version   # 0.6.2+claude-mem-import
```

The program lands at `dist/kinfold-darwin-arm64` in the checkout. Below it
is `$IMPORT`:

```sh
IMPORT="$PWD/dist/kinfold-darwin-arm64"
```

It is the same kind of program as the installed one. Run only the
`import` command with it, and always with `--data-dir "$HOME/.kinfold"`.
The first time it opens the store, macOS asks whether it may read the
Kinfold key from the keychain; allow it once.

## 3. Back up

```sh
kinfold backup "$HOME/kinfold-before-claude-mem.backup"
launchctl bootout "gui/$(id -u)/dev.kinfold.daemon"
cp -Rp "$HOME/.kinfold" "$HOME/kinfold-folder-before-claude-mem"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/dev.kinfold.daemon.plist"
kinfold status             # daemon up again
```

The backup is still encrypted and needs the recovery code to restore. The
folder copy is taken with the daemon stopped, so its `memory.db`, `-wal`
and `-shm` agree.

## 4. Copy claude-mem

A consistent snapshot, read-only, without stopping claude-mem:

```sh
mkdir -p "$HOME/claude-mem-import"
sqlite3 "file:$HOME/.claude-mem/claude-mem.db?mode=ro" ".backup $HOME/claude-mem-import/claude-mem.db"
```

The copy is one file in WAL mode with no `-wal` beside it; the import opens
such a file with `immutable=1`. (Copying `claude-mem.db` with its `-wal` and
`-shm` while claude-mem's worker is stopped works too: with a `-wal` beside
it, the import opens it read-only and reads the `-wal`'s rows.) In the
sandbox the copy took 6 s for 1.6 GB.

## 5. Plan and review

The plan reads only the claude-mem copy and your folders, never the store:

```sh
"$IMPORT" --data-dir "$HOME/.kinfold" import claude-mem "$HOME/claude-mem-import/claude-mem.db" --plan "$HOME/claude-mem-import/mapping.json"
```

It prints one line per claude-mem project (name, observations, Kinfold key,
rule) and how many projects each rule placed. Open `mapping.json`, and for
each entry check `into`:

- rule 1: a folder it was seen in still exists, keyed as Kinfold keys it.
- rule 2: `base/rest` takes the key `base` got under rule 1.
- rule 3: a checkout named like the base, one level down from a parent of a
  known folder.
- rule 4: nothing found; the name itself as a path key. These are the
  entries to fix by hand: set `into` to the repo's key (as
  `kinfold project list` shows it), or `"skip": true` for test and junk
  projects. An empty claude-mem name maps to `claude-mem-no-project`.

`--plan` never overwrites a file; to plan again, give a new path.

In the sandbox, where none of the Mac's folders exist, all 199 projects
fell to rule 4; on the Mac rules 1 to 3 place most of the large ones.

## 6. Empty the store

With the daemon running (purge is a daemon route):

```sh
kinfold purge --before 2100-01-01T00:00:00Z --dry-run
kinfold purge --before 2100-01-01T00:00:00Z --yes
kinfold purge --before 2100-01-01T00:00:00Z --dry-run    # must say: would remove nothing
```

This deletes every session, prompt, event, observation, summary, vector,
finding, injection, MCP read and activity row, from this Mac and from every
joined device, and overwrites them on disk (secure_delete, then a vacuum and
a WAL truncate). It keeps the key, `install.json`, settings (retention,
observer, embedding), the hub's `devices.json`, `invites.json` and
`hub-key.pem`, and the rows of `projects` (with no memory left in them). In
the sandbox the store kept its key file byte for byte, `kinfold status`
still said `database: encrypted`, and a retention setting changed before
the purge was still set after it.

## 7. Import

```sh
launchctl bootout "gui/$(id -u)/dev.kinfold.daemon"
"$IMPORT" --data-dir "$HOME/.kinfold" import claude-mem "$HOME/claude-mem-import/claude-mem.db" --apply "$HOME/claude-mem-import/mapping.json"
```

It refuses while the daemon answers, when the mapping was made from another
copy, and when the store holds a session it did not write. It prints what it
will write and asks for `yes`. Progress goes to stderr every 1,000 rows. In
the sandbox it wrote 10,440 sessions (1,935 of them stand-ins for memory
whose claude-mem session row is gone), 21,334 prompts, 123,094 observations
and 10,167 summaries in 26 s. Cut short, run the same command again: it
continues and adds nothing twice.

## 8. Start and check

```sh
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/dev.kinfold.daemon.plist"
kinfold status
kinfold project list | head -30
```

Check the counts in the apply report against the dashboard's Overview, and
open an agent in one large repo (auth-ui, datum, cloud-portal) to see recall
work. Keyword search works at once. The daemon's indexer makes the vectors
for semantic search in the background: in the sandbox (the bundled local
model, Linux arm64 under OrbStack) it made 10,080 vectors in its first
30 minutes, about 5.5 a second, so all 123,094 take about 6 hours. Search
falls back to keyword matches for memory not yet embedded. The secret scanner
checks every imported row in the background too, and its findings show in
`kinfold findings`. In the sandbox `kinfold scan` found 47 in its first
1,800 rows, and the background scanner had 791 findings 30 minutes after
the start, with the observations still to come; expect thousands, mostly
`keyed_value` and `high_entropy`. Review them with `kinfold findings`.

claude-mem can be started again any time after step 4.

## Roll back

```sh
launchctl bootout "gui/$(id -u)/dev.kinfold.daemon"
kinfold restore "$HOME/kinfold-before-claude-mem.backup"   # asks for the recovery code
```

or put the folder copy back:

```sh
launchctl bootout "gui/$(id -u)/dev.kinfold.daemon"
mv "$HOME/.kinfold" "$HOME/kinfold-after-claude-mem"
cp -Rp "$HOME/kinfold-folder-before-claude-mem" "$HOME/.kinfold"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/dev.kinfold.daemon.plist"
```

## Trying it in the sandbox

```sh
sqlite3 "file:$HOME/.claude-mem/claude-mem.db?mode=ro" ".backup /tmp/claude-mem.db"
bun run sandbox import-file /tmp/claude-mem.db
bun run sandbox kinfold import claude-mem /imports/claude-mem.db --plan /home/kinfold/mapping.json
bun run sandbox kinfold purge --before 2100-01-01T00:00:00Z --yes
bun run sandbox kinfold-offline import claude-mem /imports/claude-mem.db --apply /home/kinfold/mapping.json --yes
rm /tmp/claude-mem.db
```

`kinfold-offline` stops the sandbox daemon, runs the command, and starts the
daemon again.
