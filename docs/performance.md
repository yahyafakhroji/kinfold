# Performance

The two search rows were measured on 2026-12-23 by `src/resources/tests/vectors/knn.bench.test.ts` on an Apple M4 Mac with 16 GB, at Kinfold 0.6.3 and Bun 1.4.4, against an unencrypted store seeded with 50,000 vectors of 384 dimensions. Each search figure is the median of three runs. The two model rows come from `embed-check` in the 0.6.3 release build, one sample on each of the five targets.

| What | Time |
| --- | --- |
| Nearest 10 across every project, through the index | 25 ms (44 ms for a full scan) |
| Nearest 10 in one project of 2,500 vectors | 1.6 ms (7.6 ms for a scan) |
| Loading the local model | 0.25 to 0.88 s |
| Embedding three short texts with the local model | 50 to 145 ms |

- Prompt-time recall, measured on 2026-12-23 by `src/controllers/tests/daemon/recall.bench.test.ts` on the same Mac.
- The benchmark loads no embedding model, so it times keyword recall.
- The store is encrypted, with 30,000 memories, 150,000 captured events and 20,000 recall records.
- While the prompts ran, an observer failed and retried, captures arrived, and the dashboard read the data size, metrics and facets the whole time.
- Each prompt was a long one with a paste, timed from the client as a hook sees it:

| | p50 | p95 | max |
| --- | --- | --- | --- |
| Before (0.6.0-beta.0) | 1,472 ms | 3,541 ms | 5,054 ms |
| 0.6.3 (median of three runs) | 16 ms | 39 ms | 54 ms |

- The hook waits 200 ms, so before this almost every answer came too late to reach the model.
- In all three runs, all 30 answers carried memory. The slowest run had a p95 of 45 ms.
- The prompt path's store reads and the dashboard's reports run in three worker threads with their own read-only connections, so neither waits behind the other, and the thread that answers hooks, `/health` and captures never waits on them.

- Each embedding space has a [sqlite-vec](https://github.com/asg017/sqlite-vec) `vec0` index inside the store, partitioned by project, so a search reads one project's vectors instead of every row.
- The index only proposes candidates: the exact distances and the filters come from the stored vectors.
- Searches run in a worker thread on their own connection, so they don't hold up capture or the hooks.

[Back to the README](../README.md)
