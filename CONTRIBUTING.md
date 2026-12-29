# Contributing to Kinfold

## Build from source

- Kinfold is open source, so you can run it from a checkout, change it, and build your own program.
- You need git, [Bun](https://bun.sh) 1.5.0 (the version in `.bun-version`) and a C compiler (`xcode-select --install` on macOS, `build-essential` on Debian or Ubuntu), because Kinfold builds its encryption library from pinned source.

```sh
git clone https://github.com/yahyafakhroji/kinfold.git
cd kinfold
bun install
bun tools/build-sqlite3mc.ts   # builds the pinned sqlite3mc into .cache
bun tools/fetch-vec0.ts        # downloads the pinned sqlite-vec build for semantic search
bun tools/fetch-model.ts       # downloads the pinned embedding model and checks every file
bun run dashboard:build        # builds the dashboard (src/ui/dashboard) the daemon serves
```

Run the tests and the type check:

```sh
bun test
bun run typecheck
```

- Run any command from source with `bun src/controllers/cli/kinfold.ts`, for example `bun src/controllers/cli/kinfold.ts install --dry-run`.
- A source run reports version `0.0.0-dev` and skips the release checksum check.
- It wires your real agents and service the same way a release does, so try changes with `--dry-run` first, or give the run a throwaway home: `HOME=$(mktemp -d) bun src/controllers/cli/kinfold.ts install --dry-run`.

Check that the right memories still come back after a change to search, the cutoffs or the embedding model:

```sh
bun tools/recall-eval.ts           # the scores on the public test set
bun tools/recall-eval.ts --show    # and what each tuning prompt was given and missed
bun tools/recall-eval.ts --write   # store new scores
```

- The set in `tools/recall-eval/` has 314 memories taken from Kinfold's pull requests and 200 prompts, each labelled with the memories that would help. The run uses a throwaway store, never yours.
- CI fails when any of the three shares falls below `scores.json`. If the trade is worth it, commit the new scores and say why in the pull request.
- 40 prompts are marked `aside`. They are scored apart and `--show` leaves them out, so a rule tuned on the other 160 can be checked on them. Do not tune on them.
- Label a prompt by what would help the person asking, whatever the ranking returns.

Measure recall on your own memory. Run this yourself, in a terminal:

```sh
kinfold backup ~/recall.kfb
bun tools/recall-private.ts ~/recall.kfb
```

- It asks for your recovery code, then replays 200 of your prompts on a copy of the backup, each against the memory that existed when you asked it. It never opens the store Kinfold uses, and it removes the copy when it ends or stops.
- Before anything is sent it says how many prompts and memories go to Anthropic through your `claude` command, and about how many tokens. It leaves out text the secret rules flag, but those rules can miss a secret.
- You then mark 41 memories, each from another prompt when there are enough, one key each. `q` stops and keeps your marks. The scores appear only when you and the judge agree on at least 80%.
- Marks made with one key only cannot confirm the judge. The tool says so after 10 of them and offers to stop. If all 41 are the same it shows no scores, and the next run offers to mark them again.
- Run the same command again to go on after a stop. `~/recall.kfb-recall/run.json` keeps ids, marks and counts, and no text.

Parts of the README are generated, and a test fails when they are out of date:

```sh
bun tools/gen-agent-table.ts   # the agent summary and table, from the install profiles
bun tools/readme-art.ts        # the pictures in assets/readme
```

To build a single program for this machine, pick its target (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64` or `windows-x64`) and a version:

```sh
bun tools/build-release.ts darwin-arm64 0.1.0-local.1
./dist/kinfold-darwin-arm64 --version
```

- The build embeds the sqlite3mc, sqlite-vec and embedding model files from `.cache`, so build on the platform you target.
- `./dist/kinfold-<target> embed-check` loads the bundled model and embeds three fixed texts, which shows the program carries a working model.
- `.github/workflows/release-build.yml` shows the same steps CI runs for each target.

## Changes and releases

Every pull request that changes what users get (anything under `src/`, `scripts/`, `tools/` or `npm/`, or the packaging files) adds a changeset, and CI fails one that doesn't:

```sh
bunx changeset          # pick patch, minor or major, then write the changelog line
bunx changeset --empty  # a docs or tests change with no release note
```

Start the line with `BREAKING:` for any change a script or user could notice, in 0.x too. `.changeset/README.md` has the details.

Releases come from those files:

1. Each merge to main opens or updates one pull request named `Version x.y.z`. It runs `changeset version`, which sets the version in `package.json` and writes `CHANGELOG.md`.
2. The maintainer merges that pull request, and the merge tags `vx.y.z`. The release workflow builds every program, smoke-tests them on each OS against a GitHub prerelease, then promotes the Release and publishes to npm. The Release notes carry that version's `CHANGELOG.md` section.
3. Once npm lists a final release, the last job publishes `server.json` to the MCP Registry. Prereleases are not listed there.

- Nothing is published without the maintainer's approval.
- The jobs that create the GitHub Release, promote it and publish to npm run in the `release` environment, which has the maintainer as its required reviewer.
- A release pauses at each of those jobs until the maintainer clicks "Approve and deploy" on the run; the builds and the smoke run without waiting. npm's trusted publisher for each package is pinned to the `release` environment, so a publish from outside it is refused.
- npm takes minutes to serve what it accepted, so the npm job publishes the platform packages, waits up to 30 minutes until npm serves all of them, and only then publishes `kinfold`. If it gives up, use "Re-run failed jobs" once npm has caught up: what is already published is skipped.
- The MCP Registry job waits for no approval, because it only runs after the npm publish you approved. If it fails, the release itself is complete: use "Re-run failed jobs" to finish the listing.
- A version in the MCP Registry cannot be changed. To warn people off a bad one, sign in with `mcp-publisher login github` and run `mcp-publisher status --status deprecated --message "<why>" io.github.yahyafakhroji/kinfold <version>`.
- The job that creates the GitHub Release signs `SHA256SUMS` with `KINFOLD_RELEASE_SIGNING_KEY`, a secret of the `release` environment. Installed programs refuse an update that none of the keys in `src/system/release-key.ts` signed.
  - `bun tools/release-key.ts new <file>` makes a key: it writes the private half to the file and prints the public half.
  - To change keys, first ship a release that lists the old and the new public key and is signed with the old one. Programs that skipped that release refuse the ones signed with the new key, and have to be installed again.
- The version workflow creates the `v*` tags. Anyone with write access can create one too, but no one can move or delete one, admins included. Decide who may create them before you give anyone else write access.

- Betas come from the `beta` branch in changesets pre mode (`bunx changeset pre enter beta` there).
- Its versions look like `0.6.0-beta.1` and publish as GitHub prereleases and under npm's `next` tag.
- Main never enters pre mode, so patches keep shipping from main while a beta runs.
- A push to `beta` can publish a prerelease, so give `beta` the same ruleset as main before you create it.
- To end a beta, run `bunx changeset pre exit` on `beta` and merge it into main; its changesets then go into main's next Version PR.

If a release never started after its tag was pushed, the next push to main starts it, or you can start it yourself with `gh workflow run release.yml --ref v<version>`.

- GitHub refuses to start a workflow that names an action the repository does not allow (Settings, Actions, General). Allow a new action there first, then add it to the list in `tools/workflow-pins.test.ts`. An action allowed at one commit, such as `sigstore/cosign-installer`, needs both changed for each update.
- The version workflow uses the workflow's own token, so the repository needs "Allow GitHub Actions to create and approve pull requests" turned on (Settings, Actions, General).
- A pull request opened by that token gets no CI run of its own.
- The version pull request changes only `package.json`, `CHANGELOG.md`, `.changeset/` and the version that the Claude Code plugin names (`claude-plugin/skills/setup/SKILL.md` and `claude-plugin/.claude-plugin/plugin.json`), and it needs the maintainer's merge.

## The site

Kinfold's page is https://hiyahya.dev/kinfold/. It is built in the [yahyafakhroji/cv](https://github.com/yahyafakhroji/cv) repo, and its text lives there.

- Each build reads this repo's `main`: the agent table in `README.md`, the recordings in `assets/`, and the headings and files the page links to.
- Renaming one of those headings or files, or changing the shape of the agent table, stops the site's next build until the site is updated too.
- A change here shows on the page after the site's next build.
