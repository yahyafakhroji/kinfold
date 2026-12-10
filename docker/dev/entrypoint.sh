#!/bin/sh
# The sandbox container's main process. The daemon listens on 127.0.0.1
# inside the container, which Docker cannot publish, so socat forwards the
# container's own address to the daemon's loopback port. The daemon runs on
# 47811 inside too: it refuses any Host header but 127.0.0.1:<its port>, and
# the browser on the Mac sends 127.0.0.1:47811. The daemon starts once
# `kinfold install` has finished setting up the data dir (sandbox.sh up runs
# it on a fresh home; install.json is the last file it writes).
set -eu

daemon_port="${KINFOLD_PORT:-47811}"
address="$(hostname -i | awk '{ print $1 }')"

socat "TCP-LISTEN:47811,bind=$address,fork,reuseaddr" "TCP:127.0.0.1:$daemon_port" &
socat "TCP-LISTEN:47812,bind=$address,fork,reuseaddr" "TCP:127.0.0.1:$((daemon_port + 1))" &

installed="$HOME/.kinfold/install.json"
if [ ! -f "$installed" ]; then
  echo "kinfold-sandbox: waiting for kinfold install to set up $HOME/.kinfold"
  while [ ! -f "$installed" ]; do sleep 1; done
fi

# The daemon is restarted when it exits, except while /tmp/kinfold-daemon-hold
# exists: `bun run sandbox kinfold-offline` holds it to run a command with the
# store to itself, and the container and /imports stay up meanwhile.
cd /work
hold=/tmp/kinfold-daemon-hold
child=''
stop() {
  touch "$hold"
  [ -n "$child" ] && kill -TERM "$child" 2>/dev/null
  wait
  exit 0
}
trap stop TERM INT
while :; do
  if [ -f "$hold" ]; then
    sleep 1
    continue
  fi
  bun src/controllers/daemon/main.ts &
  child=$!
  wait "$child" || true
  child=''
  sleep 1
done
