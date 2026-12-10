#!/usr/bin/env bash
# `bun run sandbox <command>`: drives the dev sandbox in docker/dev/, a
# Kinfold from this checkout in a container that cannot reach the real one.
# See docker/dev/README.md. Written for bash 3.2, the one macOS ships.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
compose_file="$here/compose.yaml"
container=kinfold-sandbox
home_volume=kinfold-sandbox-home
url=http://127.0.0.1:47811
cli=/work/src/controllers/cli/kinfold.ts

usage() {
  cat >&2 <<'USAGE'
usage: bun run sandbox <command>
  up [compose up flags]   build the image if missing, start, install on a fresh home
  down                    stop and remove the container; the volumes stay
  kinfold <args...>       run the kinfold CLI from /work/src in the container
  kinfold-offline <args...> the same with the daemon stopped (imports, emptying the store)
  shell [bash args...]    a shell in the container (shell -c '<command>' runs one)
  logs [docker logs flags] the daemon's output
  reset [--yes]           delete the sandbox's home volume (its data, keys and config)
  import-file <path>      copy a file (and its -wal and -shm) to /imports, read-only
USAGE
}

compose() {
  KINFOLD_SANDBOX_UID="$(id -u)" KINFOLD_SANDBOX_GID="$(id -g)" docker compose -f "$compose_file" "$@"
}

# The last guard: the container's home must be the sandbox's own volume, and
# the checkout at /work the only host path it mounts. Anything else and every
# command stops before it runs inside.
guard() {
  local mounts entry home_ok=0
  if ! mounts="$(docker inspect --format '{{range .Mounts}}{{.Type}}:{{.Name}}:{{.Destination}} {{end}}' "$container" 2>/dev/null)"; then
    echo "the sandbox is not running; start it with: bun run sandbox up" >&2
    exit 1
  fi
  for entry in $mounts; do
    case "$entry" in
      "volume:$home_volume:/home/kinfold") home_ok=1 ;;
      bind:*:/work) ;;
      bind:*)
        echo "refusing: the sandbox container mounts a host path other than the checkout ($entry)" >&2
        exit 1 ;;
    esac
  done
  if [ "$home_ok" != 1 ]; then
    echo "refusing: the sandbox container's home is not the $home_volume volume" >&2
    exit 1
  fi
}

# -t only when there is a terminal, so a piped or scripted call still works.
exec_flags() {
  if [ -t 0 ] && [ -t 1 ]; then echo "-it"; else echo "-i"; fi
}

cmd_up() {
  compose up -d "$@"
  guard
  # Docker fills a named volume from the image only while it is empty, so a
  # changed lockfile or model pin needs these; both are quick when nothing changed.
  docker exec "$container" bun install --frozen-lockfile
  docker exec "$container" bun tools/fetch-model.ts
  if ! docker exec "$container" test -f /home/kinfold/.kinfold/install.json; then
    echo "fresh sandbox home: running kinfold install"
    docker exec "$container" bun "$cli" install --yes --no-path --port 47811
  fi
  if ! docker exec "$container" test -f /work/src/ui/dashboard/dist/index.html; then
    echo "building the dashboard"
    docker exec "$container" bun run dashboard:build
  fi
  wait_health
  echo "sandbox up: $url"
  echo "a dashboard login link: bun run sandbox kinfold dashboard --print"
}

# The entrypoint keeps the daemon stopped while the hold file exists, so a
# command that must have the store to itself runs with the container (and
# /imports) still up.
hold=/tmp/kinfold-daemon-hold
daemon=src/controllers/daemon/main.ts

wait_health() {
  local tries=0
  until curl -fsS -m 2 "$url/health" >/dev/null 2>&1; do
    tries=$((tries + 1))
    if [ "$tries" -ge 60 ]; then
      echo "the sandbox daemon did not answer on $url/health within 60 s; see: bun run sandbox logs" >&2
      return 1
    fi
    sleep 1
  done
}

cmd_offline() {
  guard
  docker exec "$container" touch "$hold"
  docker exec "$container" pkill -TERM -f "$daemon" || true
  local tries=0
  while docker exec "$container" pgrep -f "$daemon" >/dev/null; do
    tries=$((tries + 1))
    if [ "$tries" -ge 60 ]; then
      docker exec "$container" rm -f "$hold"
      echo "the sandbox daemon did not stop within 60 s" >&2
      exit 1
    fi
    sleep 1
  done
  local status=0
  docker exec $(exec_flags) "$container" bun "$cli" "$@" || status=$?
  docker exec "$container" rm -f "$hold"
  wait_health
  return "$status"
}

cmd_reset() {
  local yes=0
  case "${1:-}" in
    --yes) yes=1 ;;
    '') ;;
    *) usage; exit 2 ;;
  esac
  if [ "$yes" != 1 ]; then
    if [ ! -t 0 ] && [ -z "${KINFOLD_SANDBOX_ASSUME_TTY:-}" ]; then
      echo "reset deletes the sandbox's data; type yes on a terminal, or pass --yes" >&2
      exit 1
    fi
    printf 'delete the %s volume (all sandbox data, keys and config)? type yes: ' "$home_volume" >&2
    local answer=''
    read -r answer || true
    if [ "$answer" != yes ]; then
      echo "nothing deleted" >&2
      exit 1
    fi
  fi
  compose down
  docker volume rm "$home_volume"
  echo "sandbox home deleted; bun run sandbox up starts it empty"
}

file_size() {
  wc -c < "$1" | tr -d ' '
}

cmd_import_file() {
  if [ "$#" -ne 1 ] || [ ! -f "$1" ]; then
    echo "import-file takes one existing file" >&2
    exit 2
  fi
  guard
  local source="$1" name targets='' file target size copied
  name="$(basename "$source")"
  for file in "$source" "$source-wal" "$source-shm"; do
    [ -f "$file" ] || continue
    target="/imports/$(basename "$file")"
    docker cp "$file" "$container:$target"
    targets="$targets $target"
  done
  docker exec -u root "$container" chmod 0444$targets
  for file in "$source" "$source-wal" "$source-shm"; do
    [ -f "$file" ] || continue
    target="/imports/$(basename "$file")"
    size="$(file_size "$file")"
    copied="$(docker exec "$container" stat -c %s "$target")"
    if [ "$size" != "$copied" ]; then
      echo "$target: $copied bytes, but $file has $size; the file changed while it was copied, try again" >&2
      exit 1
    fi
    echo "$target: $size bytes"
  done
  echo "imported $name read-only into /imports"
}

command="${1:-}"
[ "$#" -gt 0 ] && shift
case "$command" in
  up) cmd_up "$@" ;;
  down) compose down ;;
  kinfold) guard; docker exec $(exec_flags) "$container" bun "$cli" "$@" ;;
  kinfold-offline) cmd_offline "$@" ;;
  shell) guard; docker exec $(exec_flags) "$container" bash "$@" ;;
  logs) guard; docker logs "$@" "$container" ;;
  reset) cmd_reset "$@" ;;
  import-file) cmd_import_file "$@" ;;
  *) usage; exit 2 ;;
esac
