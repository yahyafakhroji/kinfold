#!/usr/bin/env bash
# Runs tools/fetch-model.ts up to 3 times. Hugging Face answered 504 or nothing
# for 2 minutes to some runners while others downloaded the same file.
set -euo pipefail

ATTEMPTS=3
RETRY_WAIT_SECONDS="${MODEL_RETRY_WAIT_SECONDS:-15}"

for attempt in $(seq 1 "$ATTEMPTS"); do
  if bun tools/fetch-model.ts; then exit 0; fi
  echo "model download attempt $attempt of $ATTEMPTS failed"
  if [ "$attempt" -lt "$ATTEMPTS" ]; then sleep "$((attempt * RETRY_WAIT_SECONDS))"; fi
done
exit 1
