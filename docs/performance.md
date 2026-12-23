# Performance

## Test machines

The search and recall figures come from the `bench` job in CI, on GitHub's [standard hosted runners](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) for public repositories:

| Runner | Image | Processor | Memory | Storage |
| --- | --- | --- | --- | --- |
| Linux | Ubuntu 26.04, x64 | 4 vCPUs | 16 GB | 14 GB SSD |
| macOS | macOS 26, arm64 | Apple M1, 3 cores | 7 GB | 14 GB SSD |
| Windows | Windows Server 2025, x64 | 4 vCPUs | 16 GB | 14 GB SSD |

Each figure is the median of five successful runs on `main`, from commit `fbbe09e` to `56c0dd8` (2026-12-23), which cover the 0.6.3 release. Single runs vary: macOS recall p95 ranged from 32 to 78 ms across those five, and the run before them missed its macOS recall budget with a p95 of 153 ms.

## Vector search

Measured by `src/resources/tests/vectors/knn.bench.test.ts` against an unencrypted store seeded with 50,000 vectors of 384 dimensions. A full scan is in brackets.

| Nearest 10 | Linux | macOS | Windows |
| --- | --- | --- | --- |
| Across every project, through the index | 43 ms (71 ms) | 42 ms (73 ms) | 56 ms (78 ms) |
| In one project of 2,500 vectors | 2.8 ms (12 ms) | 3.0 ms (12 ms) | 3.2 ms (14 ms) |

## Local model

From `embed-check` in the 0.6.3 release build, one sample on each of the five release targets:

| What | Time |
| --- | --- |
| Loading the local model | 0.25 to 0.88 s |
| Embedding three short texts | 50 to 145 ms |

## Prompt-time recall

- Measured by `src/controllers/tests/daemon/recall.bench.test.ts`.
- The benchmark loads no embedding model, so it times keyword recall.
- The store is encrypted, with 30,000 memories, 150,000 captured events and 20,000 recall records.
- While the prompts ran, an observer failed and retried, captures arrived, and the dashboard read the data size, metrics and facets the whole time.
- Each prompt was a long one with a paste, timed from the client as a hook sees it:

| Runner | p50 | p95 | max |
| --- | --- | --- | --- |
| Linux | 22 ms | 33 ms | 41 ms |
| macOS | 28 ms | 63 ms | 74 ms |
| Windows | 20 ms | 41 ms | 45 ms |

- In all fifteen results, all 30 answers carried memory.
- The hook waits 200 ms. On 0.6.0-beta.0, measured on one Apple-silicon Mac, recall took 1,472 ms at p50 and 3,541 ms at p95, so almost every answer came too late to reach the model.

## How search stays out of the way

- The prompt path's store reads and the dashboard's reports run in three worker threads with their own read-only connections, so neither waits behind the other, and the thread that answers hooks, `/health` and captures never waits on them.
- Each embedding space has a [sqlite-vec](https://github.com/asg017/sqlite-vec) `vec0` index inside the store, partitioned by project, so a search reads one project's vectors instead of every row.
- The index only proposes candidates: the exact distances and the filters come from the stored vectors.
- Searches run in a worker thread on their own connection, so they don't hold up capture or the hooks.

[Back to the README](../README.md)
