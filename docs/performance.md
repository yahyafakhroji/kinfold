# Performance

Measured on 2026-11-16 by `src/resources/tests/vectors/knn.bench.test.ts` on an Apple-silicon Mac, against a store seeded with 50,000 vectors of 384 dimensions:

| What | Time |
| --- | --- |
| Nearest 10 across every project, through the index | 26 ms (38 ms for a full scan) |
| Nearest 10 in one project of 2,500 vectors | 1.4 ms (8.5 ms for a scan) |
| Loading the local model | 0.2 to 1 s on the five release targets |
| Embedding three short texts with the local model | 39 to 176 ms on the same runners |

- Prompt-time recall, measured on 2026-11-17 by `src/controllers/tests/daemon/recall.bench.test.ts` on an Apple-silicon Mac.
- The store is encrypted, with 30,000 memories, 150,000 captured events and 20,000 recall records.
- While the prompts ran, an observer failed and retried, captures arrived, and the dashboard read the data size, metrics and facets the whole time.
- Each prompt was a long one with a paste, timed from the client as a hook sees it:

| | p50 | p95 | max |
| --- | --- | --- | --- |
| Before (0.6.0-beta.0) | 1,472 ms | 3,541 ms | 5,054 ms |
| Now | 37 ms | 67 ms | 160 ms |

- The hook waits 200 ms, so before this almost every answer came too late to reach the model.
- Now 29 of 30 answers carried memory.
- The prompt path's store reads and the dashboard's reports run in two worker threads with their own read-only connections, so neither waits behind the other, and the thread that answers hooks, `/health` and captures never waits on them.

- Each embedding space has a [sqlite-vec](https://github.com/asg017/sqlite-vec) `vec0` index inside the store, partitioned by project, so a search reads one project's vectors instead of every row.
- The index only proposes candidates: the exact distances and the filters come from the stored vectors.
- Searches run in a worker thread on their own connection, so they don't hold up capture or the hooks.

[Back to the README](../README.md)
