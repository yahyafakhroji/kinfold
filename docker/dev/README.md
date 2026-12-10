# Dev sandbox

A Kinfold built from this checkout, running in a Linux container with its own
home, data dir, key file and ports. It is where development, tries of a new
command and import experiments go, so the Kinfold you use every day
(`~/.kinfold`, the macOS keychain, the daemon on 37811, your agents' hooks)
holds only real memory.

The container mounts the checkout at `/work` and nothing else from the host.
Its home (`/home/kinfold`, which holds `~/.kinfold` and the key files),
`node_modules` and `.cache` live in the named volumes `kinfold-sandbox-home`,
`kinfold-sandbox-node-modules` and `kinfold-sandbox-cache`, so the Mac's
macOS builds are never loaded or overwritten. It publishes only
`127.0.0.1:47811` (daemon and dashboard) and `127.0.0.1:47812` (central).
`tools/dev-sandbox.test.ts` fails if the compose file breaks any of that.

Needs Docker with Compose v2 or later.

## Start it

```sh
bun run sandbox up
```

The first `up` builds the image (Debian, the pinned Bun from `.bun-version`,
and the sqlite3mc build, vec0 and embedding model from `tools/`), starts the
container, and on a fresh home runs:

```sh
kinfold install --yes --no-path --port 47811
```

No agent is installed in the container, so install wires none. There is no
user service manager either, so install sets up no service; the container's
own entrypoint runs the daemon from `/work/src` once install has finished.
The daemon listens on 47811 inside the container as well, because it only
answers requests whose Host is `127.0.0.1:<its port>`; a socat forwarder
passes the published port through to its loopback listener.

`up` also builds the dashboard into `src/ui/dashboard/dist` when it is
missing. After a change to the Dockerfile, `tools/` or the lockfile, rebuild
with `bun run sandbox up --build`. Edits under `src/` show up without a
rebuild; restart the daemon to load them with `bun run sandbox down` and
`bun run sandbox up`.

## Use it

```sh
bun run sandbox kinfold status
bun run sandbox kinfold dashboard --print   # a one-time login link for http://127.0.0.1:47811
bun run sandbox shell                       # bash in the container
bun run sandbox shell -c 'ls ~/.kinfold'
bun run sandbox logs -f
bun run sandbox kinfold-offline <args>      # the same with the daemon stopped, then started again
```

The entrypoint restarts the daemon whenever it exits, except while
`/tmp/kinfold-daemon-hold` exists in the container. `kinfold-offline`
creates that file, stops the daemon, runs the command, removes the file and
waits for `/health`, so a command that needs the store to itself (an
import) runs with the container and `/imports` still up. After changing
`entrypoint.sh`, rebuild with `bun run sandbox up --build`.

## Import a file

```sh
cp ~/.claude-mem/claude-mem.db /tmp/claude-mem.db   # optional: a quiet copy to import from
bun run sandbox import-file /tmp/claude-mem.db
```

`import-file` copies the file, and a `-wal` and `-shm` beside it, into
`/imports` in the container, makes them read-only (0444), and checks each
copy's size against the source. A size mismatch means the file changed while
it was copied; run it again, or copy from a quiet copy. `/imports` is inside
the container, so `down` empties it. `docker/dev/import-claude-mem.md` walks
through importing the claude-mem history this way, and on the Mac.

## Stop and wipe

```sh
bun run sandbox down          # stop; the data stays
bun run sandbox reset         # delete kinfold-sandbox-home after a typed yes
bun run sandbox reset --yes   # the same, without asking (needed off a terminal)
```

`reset` removes only the home volume. The `node_modules` and `.cache` volumes
stay, so the next `up` does not reinstall them. To remove those as well:
`docker volume rm kinfold-sandbox-node-modules kinfold-sandbox-cache`.

## Limits

- The macOS-only parts (the keychain, the LaunchAgent, the FileVault check)
  do not exist on Linux. The test suite covers them with fakes.
- The agents on the Mac stay wired to the real Kinfold. Try capture with
  recorded fixtures, or with an agent run inside the container.
- Docker leaves empty `node_modules` and `.cache` folders in the checkout as
  mount points when they are missing; both are ignored by git.
