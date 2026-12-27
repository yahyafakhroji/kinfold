// Compares what memories cite with the code as it is now, in the background:
// which cited files were deleted or renamed since, and which names the memory
// mentions a later commit took out and are nowhere in the code now. "Now" is the
// checkout of the project's latest session plus the default branch, so a file
// missing only on a feature branch still counts as there. Git runs as a child
// the daemon awaits, never on the prompt path, when a commit has moved either
// branch and otherwise once an hour. Any doubt (no git, another repo in the folder, a git
// that fails) leaves the marks as they are.

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { errorMessage } from '../../system/errors'
import { rebuildProjectPacks } from '../context/packs'
import type { Database } from '../sqlite/types'
import { type CheckedMemory, type CodeMark, type MovedFile, memoriesWithFiles, recentProjects, saveCodeMarks, sessionFolders } from '../store/code-state-store'
import { asyncGitRunnerWithTimeout, resolveProjectKeyAsync } from '../store/project-key'
import { canonicalKey } from '../store/project-merge'
import { stringList } from '../store/json-list'
import { type GitLines, gitLines } from './git-lines'
import { type FileState, type History, fileStateSince, indexHistory, isShortLived, projectPath } from './history'
import { WORD_PATTERN, codeNames, namesInWord } from './names'

/** Projects without a session for this long are not checked. */
export const RECENT_PROJECT_MS = 14 * 24 * 60 * 60_000
/** The newest memories checked per project. */
export const MAX_CHECKED = 5_000
/** A project is looked at again after this even when no branch moved: a memory can arrive late, move in with a merged project, or lose its mark to a rewrite. */
export const RECHECK_MS = 60 * 60_000
const MAX_FOLDERS = 10
const GIT_TIMEOUT_MS = 5_000

export interface CodeCheckerOptions {
  db: Database
  log: (line: string) => void
  now?: () => number
  /** False once the store is closed or replaced: git may still be running then. */
  open?: () => boolean
  git?: GitLines
  /** Runs the write; the daemon times it for its stall watch. */
  step?: <T>(label: string, fn: () => T) => T
}

export interface CodeChecker {
  /** Checks every recent project whose code moved since its last check, or whose last check is an hour old. One tick runs at a time. */
  tick: () => Promise<void>
}

interface Checkout {
  /** The top folder, forward slashes. */
  root: string
  /** Every checkout of the repo, longest path first, to shorten absolute paths. */
  roots: string[]
  head: string
  /** HEAD and the default branch, as commits, each once. */
  tips: string[]
}

/** A memory with the names worth checking. */
interface Claim {
  memory: CheckedMemory
  names: string[]
}

const shortGit = asyncGitRunnerWithTimeout(GIT_TIMEOUT_MS)
/** The user's git config may change what log prints; these put it back. `-l0`: past a limit, git reports renames as deletions. */
const LOG_ARGS = ['--no-show-signature', '--no-color', '--no-relative', '--no-merges', '-M', '-l0']
/** A name leaving a document or a changeset has not left the code. */
const CODE_ONLY = ['--', '.', ':(exclude,top).changeset', ...['*.md', '*.mdx', '*.markdown', '*.rst', '*.adoc', '*.txt', 'README', '*/README'].map((name) => `:(exclude,top,icase)${name}`)]
const WORD = new RegExp(WORD_PATTERN, 'g')
const branchRefs = (name: string): string[] => [`refs/heads/${name}`, `refs/remotes/origin/${name}`]
const DEFAULT_BRANCHES = ['refs/remotes/origin/HEAD', ...branchRefs('main'), ...branchRefs('master')]
/** Looked for only when none of those exists. */
const OTHER_TRUNKS = [...branchRefs('develop'), ...branchRefs('trunk')]

/** The newest commit among the refs that exist: a local main may be ahead of the remote's, or far behind it. */
async function newestOf(cwd: string, refs: readonly string[]): Promise<string | undefined> {
  const listed = await shortGit(cwd, ['for-each-ref', '--sort=-committerdate', '--count=1', '--format=%(objectname)', ...refs])
  return listed?.trim() || undefined
}

async function readCheckout(cwd: string): Promise<Checkout | null> {
  const [root, head] = await Promise.all([shortGit(cwd, ['rev-parse', '--show-toplevel']), shortGit(cwd, ['rev-parse', '--verify', 'HEAD'])])
  if (root === null || head === null) return null
  const base = await newestOf(cwd, DEFAULT_BRANCHES) ?? await newestOf(cwd, OTHER_TRUNKS)
  const listed = (await shortGit(cwd, ['worktree', 'list', '--porcelain']))?.split('\n') ?? []
  const worktrees = listed.filter((line) => line.startsWith('worktree ')).map((line) => line.slice('worktree '.length).trim())
  return {
    root,
    roots: [...new Set([root, ...worktrees])].sort((a, b) => b.length - a.length),
    head,
    tips: [...new Set([head, ...(base === undefined ? [] : [base])])],
  }
}

/** Answers whether a path in the tree, other than `except`, ends with `path` below some folder. */
function pathEndings(tree: ReadonlySet<string>): (path: string, except: string | null) => boolean {
  const nameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1)
  const byName = new Map<string, string[]>()
  for (const path of tree) {
    const same = byName.get(nameOf(path))
    if (same === undefined) byName.set(nameOf(path), [path])
    else same.push(path)
  }
  return (path, except) => byName.get(nameOf(path))?.some((other) => other !== except && other.endsWith(`/${path}`)) ?? false
}

export function createCodeChecker(options: CodeCheckerOptions): CodeChecker {
  const { db, log } = options
  const now = options.now ?? Date.now
  const open = options.open ?? (() => true)
  const git = options.git ?? gitLines
  const step = options.step ?? (<T>(_label: string, fn: () => T): T => fn())
  /** Project to its last check: the branch tips then, and when. */
  const lastChecks = new Map<string, { tips: string; at: number }>()
  let running = false

  const linesOf = async (checkout: Checkout, args: readonly string[]): Promise<string[]> => {
    const lines: string[] = []
    await git(checkout.root, args, (line) => lines.push(line))
    return lines
  }

  /** Which of `names` are words of the code now. */
  const wordsIn = async (checkout: Checkout, names: ReadonlySet<string>): Promise<Set<string>> => {
    const found = new Set<string>()
    if (names.size === 0) return found
    // `-a`: git calls a file binary when .gitattributes says `-diff`, and a name in it is still there.
    await git(checkout.root, ['grep', '-hoaE', '--no-line-number', '--no-column', '--no-color', '-e', WORD_PATTERN, ...checkout.tips], (word) => {
      for (const name of namesInWord(word)) if (names.has(name)) found.add(name)
      // `"\nMAX_ROWS"` in a string reads as the word nMAX_ROWS.
      if (/^[nrt]/.test(word) && names.has(word.slice(1))) found.add(word.slice(1))
    })
    return found
  }

  const checkoutOf = async (projectKey: string): Promise<Checkout | null> => {
    for (const cwd of sessionFolders(db, projectKey, MAX_FOLDERS)) {
      if (!existsSync(cwd)) continue
      const { key } = await resolveProjectKeyAsync(cwd, shortGit)
      if (!open()) return null
      // The folder may hold another repo by now; its history says nothing about this project's memory.
      if (canonicalKey(db, key) === projectKey) return readCheckout(cwd)
    }
    return null
  }

  /**
   * For each name, when commits took a line holding it out of the code, oldest
   * first, and when each commit was made. One pass over the removed lines
   * answers for every memory at once; reading the code as it was at each
   * memory's time took minutes.
   */
  const readRemovals = async (checkout: Checkout, names: ReadonlySet<string>, since: string): Promise<{ commits: number[]; removed: Map<string, number[]> }> => {
    const commits: number[] = []
    const removed = new Map<string, number[]>()
    let at = 0
    await git(checkout.root, ['log', ...LOG_ARGS, '-p', '-U0', '--no-ext-diff', '--no-textconv', '--format=@%ct', since, ...checkout.tips, ...CODE_ONLY], (line) => {
      if (/^@\d+$/.test(line)) {
        at = Number(line.slice(1)) * 1000
        commits.push(at)
      } else if (line.startsWith('-') && !line.startsWith('--- ')) {
        for (const [word] of line.matchAll(WORD)) {
          for (const name of namesInWord(word)) {
            if (!names.has(name)) continue
            const times = removed.get(name)
            if (times === undefined) removed.set(name, [at])
            else if (times.at(-1) !== at) times.push(at)
          }
        }
      }
    })
    commits.sort((a, b) => a - b)
    return { commits, removed }
  }

  /** Answers, for one memory, which of its names a later commit took out and are nowhere in the code now. */
  const readNamesGone = async (checkout: Checkout, claims: readonly Claim[], since: string): Promise<(claim: Claim) => string[]> => {
    const all = new Set(claims.flatMap((claim) => claim.names))
    const wordsNow = await wordsIn(checkout, all)
    const missing = new Set([...all].filter((name) => !wordsNow.has(name)))
    if (missing.size === 0) return () => []
    const { commits, removed } = await readRemovals(checkout, missing, since)
    return ({ memory, names }) => {
      // Work is usually committed after the memory of it is written, so what that first commit takes out is what the memory is about.
      const own = commits.find((at) => at >= memory.occurredAt)
      return own === undefined ? [] : names.filter((name) => removed.get(name)?.some((at) => at > own))
    }
  }

  /** The memories that cite a file git knows, each with its file states. */
  const judgeFiles = (memories: readonly CheckedMemory[], checkout: Checkout, history: History, tree: ReadonlySet<string>): (Claim & { files: MovedFile[]; filesGone: boolean })[] => {
    const endsAnother = pathEndings(tree)
    return memories.flatMap((memory) => {
      const cited = [...new Set(stringList(memory.files).map((file) => projectPath(file, checkout.roots)))].filter((path) => path === null || !isShortLived(path))
      const states = cited.map((path): { path: string; state: FileState } => {
        if (path === null) return { path: '', state: { state: 'unknown' } }
        const state = fileStateSince(path, memory.occurredAt, history, tree)
        // An agent working in a subfolder may cite a path from there: with such a file present, this one says nothing.
        const unsure = state.state !== 'present' && endsAnother(path, state.state === 'moved' ? state.to : null)
        // One that git stopped tracking may still be on disk.
        const untracked = state.state === 'deleted' && existsSync(join(checkout.root, path))
        return { path, state: unsure || untracked ? { state: 'unknown' } : state }
      })
      if (states.every(({ state }) => state.state === 'unknown')) return []
      const files = states.flatMap(({ path, state }): MovedFile[] => (state.state === 'moved' ? [{ path, to: state.to }] : state.state === 'deleted' ? [{ path, to: null }] : []))
      return [{ memory, files, filesGone: states.every(({ state }) => state.state === 'deleted'), names: codeNames([memory.title, ...stringList(memory.facts)]) }]
    })
  }

  const checkProject = async (projectKey: string): Promise<void> => {
    const checkout = await checkoutOf(projectKey)
    if (checkout === null || !open()) return
    const tips = checkout.tips.join(' ')
    const last = lastChecks.get(projectKey)
    if (last?.tips === tips && now() - last.at < RECHECK_MS) return
    // Set before the work: a repo git cannot read in time is tried again when it moves or an hour later, not on every tick.
    lastChecks.set(projectKey, { tips, at: now() })
    const memories = memoriesWithFiles(db, projectKey, MAX_CHECKED)
    if (memories.length === 0) return

    const since = `--since=@${Math.floor(memories.at(-1)!.occurredAt / 1000)}`
    const tree = new Set<string>()
    for (const tip of checkout.tips) await git(checkout.root, ['ls-tree', '-r', '--name-only', '--full-tree', tip], (path) => tree.add(path))
    const history = indexHistory(await linesOf(checkout,
      ['log', ...LOG_ARGS, '--diff-filter=DR', '--name-status', '--format=@%ct', since, ...checkout.tips]))
    const claims = judgeFiles(memories, checkout, history, tree)

    // `git grep` does not look inside submodules, where the code may have moved.
    const namesGone = tree.has('.gitmodules') ? (): string[] => [] : await readNamesGone(checkout, claims, since).catch((error: unknown) => {
      if (open()) log(`code check skipped names: ${errorMessage(error)}`)
      return () => null
    })

    const marks = new Map<number, CodeMark>()
    for (const claim of claims) {
      const names = namesGone(claim)
      if (claim.files.length > 0 || names === null || names.length > 0) marks.set(claim.memory.id, { filesGone: claim.filesGone, namesGone: names, files: claim.files })
    }
    if (!open()) return
    step('code check', () => {
      const { marked, cleared } = saveCodeMarks(db, memories, marks)
      if (marked + cleared === 0) return
      // A stored pack is served for up to an hour, so it would keep the old lines.
      rebuildProjectPacks(db, projectKey, now())
      log(`code check marked=${marked} cleared=${cleared}`)
    })
  }

  const tick = async (): Promise<void> => {
    if (running || !open()) return
    running = true
    try {
      for (const projectKey of recentProjects(db, now() - RECENT_PROJECT_MS)) {
        if (!open()) return
        await checkProject(projectKey).catch((error: unknown) => {
          if (open()) log(`code check failed: ${errorMessage(error)}`)
        })
      }
    } catch (error) {
      if (open()) log(`code check failed: ${errorMessage(error)}`)
    } finally {
      running = false
    }
  }
  return { tick }
}
