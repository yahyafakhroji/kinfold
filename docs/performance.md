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

## Whether the right memory comes back

The figures above are times. This test asks whether the memories added to a prompt were the ones that help. The test set has 314 memories taken from Kinfold's own pull requests and 200 prompts, each labelled with the memories that would help.

| Question | Score | 95% range |
| --- | --- | --- |
| Of the memories given, how many help? | 56.9% (103 of 181) | 50.0% to 63.8% |
| Of the memories that would help, how many are given? | 52.3% (103 of 197) | 44.3% to 60.3% |
| Of the prompts nothing would help, how many get nothing? | 100% (60 of 60) | 94.0% to 100% |

The result depends on how the prompt is worded:

| Prompt | Memories given that help | Helpful memories given |
| --- | --- | --- |
| Uses the memory's own words | 34 of 68 | 34 of 38 |
| Says it in other words | 4 of 4 | 4 of 79 |
| Names a file | 22 of 28 | 22 of 28 |
| Quotes an error message | 26 of 48 | 26 of 30 |
| Asks about a fact that was later replaced | 17 of 33 | 17 of 22 |

- **Weakest point:** a prompt that says the same thing in other words gets 4 of the 79 memories that would help.
- **Source:** `bun tools/recall-eval.ts` on 2026-12-29 with the local embedding model. CI runs it on Linux for each pull request and fails when one of the three scores drops below the stored one.
- **0.8.0:** its rule let in a memory far from the prompt's meaning on two shared words, and now it takes three. The old rule scores 38.1%, 56.3% and 83.3% on the same prompts.
- **Kept aside:** 40 of the prompts are scored apart and never used to tune the ranking.
- **Limits:** the prompts and labels were written for this test, so the set is tidier than real use. It shows whether a change makes recall better or worse, and real prompts may score differently.
- **Real prompts:** a first run on 200 real prompts, with Claude as the judge, has no published scores, because the check by hand did not confirm the judge's marks. [CONTRIBUTING.md](../CONTRIBUTING.md) shows how to run the test on your own memory.

## How search stays out of the way

- The prompt path's store reads and the dashboard's reports run in three worker threads with their own read-only connections, so neither waits behind the other, and the thread that answers hooks, `/health` and captures never waits on them.
- Each embedding space has a [sqlite-vec](https://github.com/asg017/sqlite-vec) `vec0` index inside the store, partitioned by project, so a search reads one project's vectors instead of every row.
- The index only proposes candidates: the exact distances and the filters come from the stored vectors.
- Searches run in a worker thread on their own connection, so they don't hold up capture or the hooks.

[Back to the README](../README.md)
