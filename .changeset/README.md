# Changesets

A changeset is the release note for your pull request. Add one file here when the pull request changes what users get: `src/`, `scripts/`, `tools/`, `npm/`, the Claude Code plugin (`claude-plugin/`, `.claude-plugin/`) or packaging. An installed plugin updates only when a release moves its version.

```sh
bunx changeset          # pick patch, minor or major, then write the release note
bunx changeset --empty  # a docs or tests change with no release note
```

The file names the bump and holds the note:

```md
---
"kinfold": minor
---

See what fills your store: `kinfold size` breaks it down by part.
```

## Pick the bump

| Bump | Use it for |
| --- | --- |
| `patch` | A fix, no new behaviour |
| `minor` | A new feature or setting |
| `major` | A breaking change once Kinfold is 1.0 |

## Write the note

Write for someone who uses Kinfold and has not seen the code.

- Lead with the effect: say what the user can do now, or what stopped going wrong, and name the command or page. "Add `--observer-fallback` to pick a backup model" tells them that. "Refactored observer retry loop" does not.
- Use the active voice and name who acts: you, `kinfold install`, the daemon, the dashboard.
- Keep the first paragraph on one line, under 300 characters. The update check shows only that line and cuts it there. The Version PR shows only its first sentence.
- Put flags, limits, the old behaviour and any step to take after updating in later paragraphs or a list.

## Mark breaking changes

Start the note with `BREAKING:` for any change a script or user could notice: a renamed flag, a changed output line, a moved file, a refused input that used to work. Do this in 0.x too, and for majors.

`CHANGELOG.md` keeps the prefix, and the update check lists those lines first.

## What happens next

1. Merging to main opens or updates the Version PR, which moves the pending notes into `CHANGELOG.md`.
2. Merging the Version PR tags the release. `release.yml` then builds, smoke-tests and publishes it, with that version's `CHANGELOG.md` section as the release notes.

Betas come from the `beta` branch in pre mode (`bunx changeset pre enter beta` there). Main never enters pre mode.
