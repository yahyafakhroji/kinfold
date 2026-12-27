// What git says happened to a file since a memory was written: still there,
// renamed, or deleted. Pure: the lines of a git log in, a verdict out. A file
// counts as deleted only when a commit after the memory deleted it, so a build
// output or a local note, which git never knew, is unknown and gets no label.

export type FileState = { state: 'present' } | { state: 'moved'; to: string } | { state: 'deleted' } | { state: 'unknown' }

interface Change {
  /** Position of the commit in time order. */
  commit: number
  at: number
  /** The new path of a rename; null for a deletion. */
  to: string | null
}

export type History = ReadonlyMap<string, readonly Change[]>

/** `git log` lines as check.ts asks for them: `@<commit seconds>`, then `D<tab>path` and `R<score><tab>old<tab>new`, newest first. */
export function indexHistory(lines: readonly string[]): History {
  const commits: { at: number; entries: string[][] }[] = []
  for (const line of lines) {
    if (line.startsWith('@')) commits.push({ at: Number(line.slice(1)) * 1000, entries: [] })
    else if (line !== '') commits.at(-1)?.entries.push(line.split('\t'))
  }
  // A rebase or a wrong clock can put a commit before its parent; the sort is stable on oldest-first order.
  const oldestFirst = commits.reverse().sort((a, b) => a.at - b.at)
  const history = new Map<string, Change[]>()
  oldestFirst.forEach(({ at, entries }, commit) => {
    for (const [status = '', path, to] of entries) {
      if (path === undefined || !/^[DR]/.test(status)) continue
      const change: Change = { commit, at, to: status.startsWith('R') ? to ?? null : null }
      const known = history.get(path)
      if (known === undefined) history.set(path, [change])
      else known.push(change)
    }
  })
  return history
}

/** Follows `path` from the memory's time to now. `tree` holds every path that exists now. */
export function fileStateSince(path: string, since: number, history: History, tree: ReadonlySet<string>): FileState {
  if (tree.has(path)) return { state: 'present' }
  let current = path
  let commit = -1
  let deleted = false
  for (;;) {
    const next = history.get(current)?.find((change) => change.at > since && change.commit > commit)
    if (next === undefined) break
    commit = next.commit
    deleted = next.to === null
    current = next.to ?? current
  }
  if (tree.has(current)) return { state: 'moved', to: current }
  return { state: deleted ? 'deleted' : 'unknown' }
}

/** A release deletes every changeset, so a missing one says nothing about the memory. */
export const isShortLived = (path: string): boolean => path.startsWith('.changeset/')

const LINE_SUFFIX = /:\d+(?:-\d+)?$/

/**
 * A path a memory cites, as git names it: relative to the repo, forward
 * slashes, no line number. Null when it lies outside the checkouts in `roots`
 * (forward slashes, no slash at the end).
 */
export function projectPath(cited: string, roots: readonly string[]): string | null {
  const path = cited.replaceAll('\\', '/').replace(LINE_SUFFIX, '').replace(/^\.\//, '')
  const root = roots.find((candidate) => path.startsWith(`${candidate}/`))
  const relative = root === undefined ? path : path.slice(root.length + 1)
  if (relative === '' || /^(?:\/|~|\.\.\/|[A-Za-z]:)/.test(relative)) return null
  return relative
}
