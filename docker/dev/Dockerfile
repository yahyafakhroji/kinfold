# The dev sandbox image: Linux with the pinned Bun, the C toolchain the
# installer builds sqlite3mc with, and socat for the port forwarder. The
# image also builds sqlite3mc and fetches vec0 and the embedding model with
# the repo's own tools, into /work/node_modules and /work/.cache; the
# sandbox's named volumes over those two paths start as copies of them.
# Built and run through docker/dev/compose.yaml; see docker/dev/README.md.

FROM debian:bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential ca-certificates curl git procps socat unzip \
  && rm -rf /var/lib/apt/lists/*

# Bun from .bun-version, checked against tools/bun-pins.txt, the same way CI installs it.
COPY .bun-version /opt/bun-pin/.bun-version
COPY tools/install-bun.sh tools/bun-pins.txt /opt/bun-pin/tools/
RUN RUNNER_TEMP=/opt/bun-pin bash /opt/bun-pin/tools/install-bun.sh \
  && install -m 0755 "$(find /opt/bun-pin/bun-install -type f -name bun | head -n 1)" /usr/local/bin/bun \
  && rm -rf /opt/bun-pin

# The user matches the checkout's owner on the Mac (sandbox.sh passes its
# uid and gid), so files the container writes into /work are not root's.
ARG UID=1000
ARG GID=1000
RUN groupadd -o -g "$GID" kinfold \
  && useradd -o -m -u "$UID" -g "$GID" -d /home/kinfold -s /bin/bash kinfold \
  && mkdir /work /imports \
  && chown kinfold:kinfold /work /imports

USER kinfold
WORKDIR /work

COPY --chown=kinfold:kinfold package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY --chown=kinfold:kinfold tsconfig.json ./
COPY --chown=kinfold:kinfold src ./src
COPY --chown=kinfold:kinfold tools ./tools
RUN bun tools/build-sqlite3mc.ts && bun tools/fetch-vec0.ts && bun tools/fetch-model.ts

COPY --chmod=0755 docker/dev/entrypoint.sh /usr/local/bin/kinfold-sandbox-entrypoint

ENV KINFOLD_PORT=47811
EXPOSE 47811 47812
ENTRYPOINT ["/usr/local/bin/kinfold-sandbox-entrypoint"]
