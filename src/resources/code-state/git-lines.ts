// git output line by line, on a child the caller awaits: listing every word of
// a large repo is more text than the daemon should hold at once. A git that
// fails, runs too long or prints too much throws, and the caller then leaves
// what it knew alone. So does one that reports an error and exits 0, as
// `git grep` does for a file version a partial clone lacks.

export const GIT_LINES_TIMEOUT_MS = 30_000
/** All the words of a large repo; one bigger than this is not read. */
export const MAX_GIT_BYTES = 256 * 1024 * 1024

export type GitLines = (cwd: string, args: readonly string[], onLine: (line: string) => void) => Promise<void>

/** `git grep` answers 1 when nothing matched. */
const NO_MATCH = 1

const ERROR_LINE = /^(?:error|fatal):/m

/** Reads all of stderr, so git never waits on a full pipe, and answers whether a line reports an error rather than a warning. */
async function reportsError(stderr: ReadableStream<Uint8Array>): Promise<boolean> {
  const decoder = new TextDecoder()
  let found = false
  let rest = ''
  for await (const chunk of stderr) {
    if (found) continue
    const text = rest + decoder.decode(chunk, { stream: true })
    found = ERROR_LINE.test(text)
    rest = text.slice(text.lastIndexOf('\n') + 1)
  }
  return found
}

export const gitLines: GitLines = async (cwd, args, onLine) => {
  // Paths as they are, not quoted as octal escapes; no lock is taken, so a git the user runs is never in the way. A partial
  // clone would fetch the file versions it lacks: a background read must not use the network, so it fails there instead.
  const child = Bun.spawn(['git', '-c', 'core.quotePath=false', '-c', 'protocol.allow=never', '-C', cwd, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', LC_ALL: 'C' },
  })
  let stopped: string | null = null
  const stop = (reason: string): void => {
    stopped ??= reason
    child.kill()
  }
  const failed = reportsError(child.stderr)
  const timer = setTimeout(() => stop('timed out'), GIT_LINES_TIMEOUT_MS)
  try {
    const decoder = new TextDecoder()
    let rest = ''
    let bytes = 0
    for await (const chunk of child.stdout) {
      bytes += chunk.byteLength
      if (bytes > MAX_GIT_BYTES) stop('printed too much')
      if (stopped !== null) break
      const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n')
      rest = lines.pop() ?? ''
      for (const line of lines) onLine(line)
    }
    const code = await child.exited
    if (stopped !== null) throw new Error(`git ${args[0]} ${stopped}`)
    if (code !== 0 && !(args[0] === 'grep' && code === NO_MATCH)) throw new Error(`git ${args[0]} exit ${code}`)
    if (await failed) throw new Error(`git ${args[0]} could not read everything`)
    if (rest !== '') onLine(rest)
  } finally {
    clearTimeout(timer)
  }
}
