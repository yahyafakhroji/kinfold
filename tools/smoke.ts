// Runs the built program through install, a hook, MCP search, encryption and
// uninstall against the home CI gives it. It is the smoke job's body on every
// OS that has a steps file under tools/smoke/: each step prints as it passes,
// the first mismatch stops the run, and a finally block always tries to
// uninstall and remove the temporary folder.
// A real home is refused unless GitHub Actions is running, so a local run
// cannot install into a developer's home. What differs per OS (the service, the
// key store label, the program name) comes from tools/smoke/<os>.ts.
//
// The job installs the agent CLIs, but nothing can log in there, so the
// observer stands in for a logged-in one: a small `claude` wrapper in front of
// the real CLI answers only the observer's print call. Every other call goes
// to the installed CLI, which is why the hook and MCP wiring are still real.
//
// Usage: bun tools/smoke.ts <program path>

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { currentPlatform } from '../src/system/platform/platform'
import { detachPlan, spawnDetached } from '../src/controllers/update/detach'
import { STAND_IN_INIT, SmokeError, loadSmokePlatform } from './smoke/platform'
import type { SmokePlatform, SmokeResult, SmokeWorld } from './smoke/platform'

export { SmokeError }
export type { SmokeResult, SmokeWorld }

const DEFAULT_PORT = 37_811
const PROGRAM_TIMEOUT_MS = 180_000
const SHORT_TIMEOUT_MS = 20_000
// Install waits up to 180 s for the daemon's /health and uninstall waits on the
// service too, so their own limit must run out first and print its message.
const SERVICE_COMMAND_TIMEOUT_MS = 240_000
// status in an empty home answers in a second or two; a compiled program that
// spins while loading its modules never does, and this fails it in seconds.
const PROBE_TIMEOUT_MS = 20_000
const SEARCH_TIMEOUT_MS = 45_000
const SEARCH_POLL_MS = 500
const OUTPUT_LIMIT = 6_000

/** The smoke writes to the default keychain and the launchd user domain, so it only runs on an ephemeral CI runner. */
export function homeForSmoke(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME ?? ''
  if (home === '') throw new SmokeError('setup', 'HOME is not set; the smoke needs a home to install into')
  if (env.GITHUB_ACTIONS !== 'true') {
    throw new SmokeError('setup', 'the smoke touches the keychain and launchd; it only runs on GitHub Actions (set GITHUB_ACTIONS=true)')
  }
  return home
}

export interface SmokeDeps {
  /** timeoutMs overrides the per-command limit; the driver passes it only for the compiled-program probe. */
  kinfold?: (world: SmokeWorld, args: readonly string[], stdin?: string, timeoutMs?: number) => Promise<SmokeResult>
  /** Test seam for the pty conversion; default platform.runConversion, else the expect-based one. */
  runConversion?: (world: SmokeWorld, operation: 'encrypt' | 'decrypt') => Promise<SmokeResult>
  /** Test seam for `decrypt` in a terminal over ssh, where key commands confirm the person; default the expect-based one. */
  runOwnerRefusal?: (world: SmokeWorld) => Promise<SmokeResult>
  /** Where HOME, PATH (to find claude) and KINFOLD_RELEASE_SUMS_URL are read; default process.env. */
  env?: NodeJS.ProcessEnv
  /** The port that must be free before install; default 37811. */
  port?: number
}

/** The steps' view of one run: the world plus the seams resolved once. */
interface Run {
  world: SmokeWorld
  platform: SmokePlatform
  kinfold: (world: SmokeWorld, args: readonly string[], stdin?: string, timeoutMs?: number) => Promise<SmokeResult>
  runConversion: (world: SmokeWorld, operation: 'encrypt' | 'decrypt') => Promise<SmokeResult>
  runOwnerRefusal: (world: SmokeWorld) => Promise<SmokeResult>
  daemon: ForegroundDaemon
  /** What `--version` printed before install; '' until then. */
  version: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cap(text: string): string {
  return text.length <= OUTPUT_LIMIT ? text : `${text.slice(0, OUTPUT_LIMIT)}<truncated>`
}

/** The command's own output, trimmed to a readable tail. Secrets never reach this path: encrypt output is not printed. */
function describe(result: SmokeResult): string {
  const parts = [
    result.stdout.trim() === '' ? '' : `stdout:\n${cap(result.stdout.trim())}`,
    result.stderr.trim() === '' ? '' : `stderr:\n${cap(result.stderr.trim())}`,
  ].filter((part) => part !== '')
  return parts.join('\n')
}

export function childEnvironment(home: string, fakeBin: string, platform: SmokePlatform, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) env[key] = value
  }
  env.HOME = home
  // Windows spells the key Path; a second PATH entry beside it would leave
  // which one the child sees to chance, so the inherited spelling is reused.
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH'
  // Some runner images put ~/.local/bin on PATH. Install would then have nothing
  // to add, and the PATH block it writes for everyone else would go untested.
  const localBin = join(home, '.local', 'bin')
  const inherited = (env[pathKey] ?? '/usr/bin:/bin').split(delimiter).filter((entry) => entry.replace(/[\\/]+$/, '') !== localBin)
  env[pathKey] = [fakeBin, ...inherited].join(delimiter).trim()
  // The data folder and the port are fixed by the smoke, so a caller's
  // environment must not move the run to another store or another daemon.
  delete env.KINFOLD_DATA_DIR
  delete env.SAM_DATA_DIR
  delete env.KINFOLD_PORT
  delete env.SAM_PORT
  delete env.KINFOLD_DB_KEYSTORE
  delete env.SAM_DB_KEYSTORE
  return { ...env, ...platform.childEnv?.(home) }
}

interface RunOptions {
  cwd: string
  env: Record<string, string>
  stdin?: string
  timeoutMs?: number
  /** Adds what the command printed to a timeout error; never set for the key conversions, whose output holds the recovery code. */
  showOutputOnTimeout?: boolean
}

// Values that follow these flags can be passwords (security's -w and -p), so
// the process tree never shows them.
const PS_COLUMNS = 'pid=,ppid=,stat=,%cpu=,etime=,command='
const DIAGNOSTIC_LINES = 80

const SECRET_FLAG = /(^|\s)(-w|-p|--password)(\s+|=)(\S+)/g

function redactSecretFlags(command: string): string {
  return command.replace(SECRET_FLAG, '$1$2$3<redacted>')
}

/**
 * The rows of `ps -ax -o pid=,ppid=,...,command=` for rootPid and everything
 * under it, parent before child, with secret flag values redacted.
 */
export function descendantsOf(psOutput: string, rootPid: number): string[] {
  const rows = new Map<number, { ppid: number; line: string }>()
  const children = new Map<number, number[]>()
  for (const raw of psOutput.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+\S+\s+\S/.exec(raw)
    if (match === null) continue
    const pid = Number(match[1])
    const ppid = Number(match[2])
    rows.set(pid, { ppid, line: redactSecretFlags(raw.trim()) })
    children.set(ppid, [...(children.get(ppid) ?? []), pid])
  }
  const lines: string[] = []
  const visit = (pid: number, depth: number): void => {
    const row = rows.get(pid)
    if (row === undefined || depth > rows.size) return
    lines.push(row.line)
    for (const child of children.get(pid) ?? []) visit(child, depth + 1)
  }
  visit(rootPid, 0)
  return lines
}

/**
 * Names what a timed-out command is waiting on before it is killed: its argv
 * and the processes under it. No env values are printed, and the key
 * conversions' argv holds only the expect script path and the program.
 */
function reportTimeout(argv: readonly string[], pid: number): void {
  const lines = [`smoke: timed out: ${redactSecretFlags(argv.join(' '))}`]
  const tree = diagnostic(['ps', '-ax', '-o', PS_COLUMNS], (text) => descendantsOf(text, pid))
  lines.push(tree.length === 0 ? 'smoke: no process tree (ps failed or the command already exited)' : 'smoke: process tree (pid ppid stat %cpu elapsed command):', ...tree.map((line) => `  ${line}`))
  // Which descriptors it holds (a socket left open, a lock) and, on macOS, the
  // native stack: idle in the event loop means an await that never settles.
  lines.push('smoke: open files:', ...diagnostic(['lsof', '-n', '-P', '-p', String(pid)], capLines).map((line) => `  ${line}`))
  if (process.platform === 'darwin') {
    lines.push('smoke: stack sample:', ...diagnostic(['/usr/bin/sample', String(pid), '1'], mainThreadStack).map((line) => `  ${line}`))
  }
  process.stderr.write(`${lines.join('\n')}\n`)
}

/** A read-only probe's output through a filter; a probe that cannot run gives one line saying so. */
function diagnostic(argv: readonly string[], filter: (text: string) => string[]): string[] {
  try {
    const result = Bun.spawnSync([...argv], { stdout: 'pipe', stderr: 'ignore' })
    if (result.exitCode !== 0) return [`${argv[0]} exited ${result.exitCode}`]
    return filter(result.stdout.toString())
  } catch (error: unknown) {
    return [`${argv[0]} could not run (${error instanceof Error ? error.message : String(error)})`]
  }
}

function capLines(text: string): string[] {
  return text.split('\n').filter((line) => line.trim() !== '').slice(0, DIAGNOSTIC_LINES).map(redactSecretFlags)
}

/** The call graph's first thread, which is the JavaScript thread in a Bun program. */
function mainThreadStack(text: string): string[] {
  const lines = text.split('\n')
  const start = lines.findIndex((line) => line.startsWith('Call graph:'))
  if (start < 0) return capLines(text)
  const graph: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '' || (graph.length > 1 && /^ {4}\d+ Thread_/.test(line))) break
    graph.push(line.replace(/\s+\(in [^)]*\)/, '').slice(0, 160))
  }
  return graph.slice(0, DIAGNOSTIC_LINES)
}

async function run(argv: readonly string[], options: RunOptions): Promise<SmokeResult> {
  const child = Bun.spawn([...argv], {
    cwd: options.cwd,
    env: options.env,
    stdin: options.stdin === undefined ? 'ignore' : new TextEncoder().encode(options.stdin),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    reportTimeout(argv, child.pid)
    child.kill()
  }, options.timeoutMs ?? PROGRAM_TIMEOUT_MS)
  try {
    const [stdout, stderr, code] = await Promise.all([
      child.stdout instanceof ReadableStream ? new Response(child.stdout).text() : '',
      child.stderr instanceof ReadableStream ? new Response(child.stderr).text() : '',
      child.exited,
    ])
    if (timedOut) {
      const output = options.showOutputOnTimeout === true ? describe({ code: -1, stdout, stderr }) : ''
      throw new SmokeError('timeout', `${argv[0]} did not finish in ${options.timeoutMs ?? PROGRAM_TIMEOUT_MS} ms${output === '' ? '' : `\n${output}`}`)
    }
    return { code, stdout, stderr }
  } finally {
    clearTimeout(timer)
  }
}

// The version probe and each MCP exchange answer at once, so they get the
// short limit; install and the rest may wait on downloads and the service.
function timeoutFor(args: readonly string[]): number {
  if (args[0] === '--version' || args[0] === 'mcp') return SHORT_TIMEOUT_MS
  if (args[0] === 'install' || args[0] === 'uninstall') return SERVICE_COMMAND_TIMEOUT_MS
  return PROGRAM_TIMEOUT_MS
}

async function kinfold(world: SmokeWorld, args: readonly string[], stdin?: string, timeoutMs?: number): Promise<SmokeResult> {
  return await run([world.program, ...args], {
    cwd: world.project,
    env: world.env,
    timeoutMs: timeoutMs ?? timeoutFor(args),
    showOutputOnTimeout: true,
    ...(stdin !== undefined ? { stdin } : {}),
  })
}

function expectOk(step: string, result: SmokeResult): void {
  if (result.code === 0) return
  const output = describe(result)
  throw new SmokeError(step, `the program exited ${result.code}${output === '' ? '' : `\n${output}`}`)
}

function expectContains(step: string, text: string, needle: string | RegExp): void {
  const found = typeof needle === 'string' ? text.includes(needle) : needle.test(text)
  if (!found) throw new SmokeError(step, `the output did not contain ${String(needle)}\n${cap(text)}`)
}

/** The job must not meet another daemon on the fixed port; silently moving ports would test a different program. */
export function ensurePortFree(port: number): void {
  let server: { stop(force?: boolean): void } | null = null
  try {
    server = Bun.listen({ hostname: '127.0.0.1', port, socket: { data() {} } })
  } catch {
    throw new SmokeError('port', `127.0.0.1:${port} is already in use; the smoke needs the default port and will not move to another one`)
  } finally {
    server?.stop(true)
  }
}

function shQuote(value: string): string {
  if (value.includes("'")) throw new SmokeError('setup', 'a path used by the smoke contains a single quote')
  return `'${value}'`
}

/**
 * The observer needs a model reply and nothing can log in. The wrapper answers
 * only the print call with one observation that cites the event it was given;
 * every other call goes to the real CLI, so version detection and MCP
 * registration keep working.
 */
export function shellStandIn(marker: string, realClaude: string): string {
  const delegate = `exec ${shQuote(realClaude)} "$@"`
  return [
    '#!/bin/sh',
    'set -eu',
    'if [ "${1:-}" != "--print" ]; then',
    delegate,
    'fi',
    'input=$(cat)',
    `ids=$(printf '%s\\n' "$input" | sed -n 's/.*Valid event_id values: *//p' | head -n 1)`,
    'id=${ids%%.*}',
    'id=${id%%,*}',
    `id=$(printf '%s' "$id" | tr -d ' ')`,
    `text=$(printf '%s\\n' "$input" | sed -n 's/.*"assistant":"\\([^"]*\\)".*/\\1/p' | head -n 1)`,
    'if [ -z "$id" ] || [ -z "$text" ]; then',
    '  exit 1',
    'fi',
    `payload='{"observations":[{"type":"discovery","title":"Smoke event ${marker}","narrative":"'"$text"'","facts":["${marker}"],"files":[],"evidence":{"strength":"interpretation","sourceEventIds":["'"$id"'"]},"relations":[]}],"summary":null}'`,
    `escaped=$(printf '%s' "$payload" | sed -e 's/\\\\/\\\\\\\\/g' -e 's/"/\\\\"/g')`,
    `printf '%s\\n' '${STAND_IN_INIT}'`,
    `printf '{"type":"result","subtype":"success","is_error":false,"result":"%s","modelUsage":{"claude-haiku":{}}}\\n' "$escaped"`,
    '',
  ].join('\n')
}

function writeObserverShim(world: SmokeWorld, realClaude: string | null): void {
  mkdirSync(world.fakeBin, { recursive: true, mode: 0o700 })
  if (realClaude === null) throw new SmokeError('setup', 'claude is not on PATH; the workflow installs it before the smoke')
  const path = join(world.fakeBin, 'claude')
  writeFileSync(path, shellStandIn(world.marker, realClaude), { mode: 0o755 })
  chmodSync(path, 0o755)
}

function jsonObjects(text: string): unknown[] {
  const values: unknown[] = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      values.push(JSON.parse(line))
    } catch {
      // The stdio server writes protocol lines only; anything else is ignored.
    }
  }
  return values
}

function replyFor(stdout: string, id: number): Record<string, unknown> | null {
  for (const value of jsonObjects(stdout)) {
    if (isRecord(value) && value.id === id && isRecord(value.result)) return value.result
  }
  return null
}

/** One stdio MCP exchange: initialize, then the tool call, then close stdin so the server exits. */
async function mcpCall(ctx: Run, tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'kinfold-smoke', version: '1' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args } },
  ].map((request) => JSON.stringify(request)).join('\n')
  const result = await ctx.kinfold(ctx.world, ['mcp'], `${requests}\n`)
  if (result.code !== 0) throw new SmokeError('mcp', `the MCP server exited ${result.code}\n${describe(result)}`)
  const reply = replyFor(result.stdout, 2)
  if (reply === null) throw new SmokeError('mcp', `the MCP server did not answer the ${tool} call\n${describe(result)}`)
  if (reply.isError === true) throw new SmokeError('mcp', `the ${tool} call failed\n${cap(JSON.stringify(reply))}`)
  return reply
}

interface SearchHit {
  id: number
  title: string
}

function searchHits(reply: Record<string, unknown>): SearchHit[] {
  const structured = isRecord(reply.structuredContent) ? reply.structuredContent : {}
  const results = Array.isArray(structured.results) ? structured.results : []
  return results.flatMap((row) => {
    if (!isRecord(row) || typeof row.id !== 'number' || typeof row.title !== 'string') return []
    return [{ id: row.id, title: row.title }]
  })
}

async function waitForSearch(ctx: Run, step: string): Promise<SearchHit> {
  const { world } = ctx
  const deadline = Date.now() + SEARCH_TIMEOUT_MS
  let last: SearchHit[] = []
  for (;;) {
    const reply = await mcpCall(ctx, 'search', { query: world.marker })
    last = searchHits(reply)
    const found = last.find((hit) => hit.title.includes(world.marker))
    if (found !== undefined) return found
    if (Date.now() >= deadline) {
      throw new SmokeError(step, `the hook event did not reach search within ${SEARCH_TIMEOUT_MS} ms; last result(s): ${JSON.stringify(last)}\n${daemonLogTail(world)}`)
    }
    await Bun.sleep(SEARCH_POLL_MS)
  }
}

/** The observation still answers after a key change, with the text the hook carried. */
async function expectEventStillSearchable(ctx: Run, step: string): Promise<void> {
  const { world } = ctx
  const hit = await waitForSearch(ctx, step)
  const fetched = await mcpCall(ctx, 'get_observations', { ids: [hit.id] })
  const structured = isRecord(fetched.structuredContent) ? fetched.structuredContent : {}
  const observations = Array.isArray(structured.observations) ? structured.observations : []
  const first = observations[0]
  const narrative = isRecord(first) && typeof first.narrative === 'string' ? first.narrative : ''
  expectContains(step, narrative, world.marker)
  expectContains(step, narrative, 'carried')
}

function daemonLogTail(world: SmokeWorld): string {
  const path = join(world.dataDir, 'logs', 'daemon.log')
  if (!existsSync(path)) return 'the daemon log does not exist'
  try {
    const text = readFileSync(path, 'utf8')
    return `daemon log tail:\n${cap(text.slice(-OUTPUT_LIMIT))}`
  } catch {
    return 'the daemon log could not be read'
  }
}

/** The interval that converts memory.db needs a terminal; expect supplies one and answers its prompts. */
export async function runPty(world: SmokeWorld, operation: 'encrypt' | 'decrypt'): Promise<SmokeResult> {
  const scriptPath = join(world.root, `expect-${operation}.exp`)
  writeFileSync(scriptPath, operation === 'encrypt' ? ENCRYPT_EXPECT : DECRYPT_EXPECT, { mode: 0o600 })
  if (!existsSync('/usr/bin/expect')) throw new SmokeError('setup', '/usr/bin/expect is missing; the key commands need a terminal')
  return await run(['/usr/bin/expect', '-f', scriptPath, world.program], {
    cwd: world.project,
    env: world.env,
    timeoutMs: PROGRAM_TIMEOUT_MS,
  })
}

/** What a key command prints when it cannot ask the person at the machine (src/controllers/install/encrypt.ts AT_THE_MAC). */
export const OWNER_REFUSAL = 'run this at the Mac itself; it asks macOS to confirm it is you'

const REMOTE_DECRYPT_EXPECT = [
  'set timeout 60',
  'log_user 1',
  'set program [lindex $argv 0]',
  'spawn $program decrypt',
  'expect {',
  '  eof {}',
  '  timeout { exit 2 }',
  '}',
  'catch wait result',
  'exit 0',
  '',
].join('\n')

/** decrypt in a terminal, as an ssh login: it must refuse at once, with no dialog and nothing changed. */
export async function runRemoteDecrypt(world: SmokeWorld): Promise<SmokeResult> {
  const scriptPath = join(world.root, 'expect-remote-decrypt.exp')
  writeFileSync(scriptPath, REMOTE_DECRYPT_EXPECT, { mode: 0o600 })
  if (!existsSync('/usr/bin/expect')) throw new SmokeError('setup', '/usr/bin/expect is missing; the key commands need a terminal')
  return await run(['/usr/bin/expect', '-f', scriptPath, world.program], {
    cwd: world.project,
    env: { ...world.env, SSH_CONNECTION: '192.0.2.1 50000 192.0.2.2 22' },
    timeoutMs: PROGRAM_TIMEOUT_MS,
  })
}

const ENCRYPT_EXPECT = [
  'set timeout 180',
  'log_user 0',
  'set program [lindex $argv 0]',
  'spawn $program encrypt',
  'expect {',
  '  -re {([0-9A-HJKMNP-TV-Z]{5}-){10}[0-9A-HJKMNP-TV-Z]{5}} {',
  '    set code $expect_out(0,string)',
  '    set groups [split $code "-"]',
  '    set tail "[lindex $groups end-1][lindex $groups end]"',
  '    expect {',
  // Without the trailing space: on a terminal the question is drawn on a line of its own.
  '      "to confirm you saved it:" {}',
  '      timeout { exit 2 }',
  '      eof { exit 3 }',
  '    }',
  '    send "$tail\\r"',
  '  }',
  '  timeout { exit 4 }',
  '  eof { exit 5 }',
  '}',
  'expect {',
  '  eof {}',
  '  timeout { exit 6 }',
  '}',
  'catch wait result',
  'exit [lindex $result 3]',
  '',
].join('\n')

const DECRYPT_EXPECT = [
  'set timeout 180',
  'log_user 1',
  'set program [lindex $argv 0]',
  'spawn $program decrypt',
  'expect {',
  // Answered once: the frame draws the question again as it records the answer.
  '  "Type decrypt to go on:" {',
  '    send "decrypt\\r"',
  '    expect {',
  '      eof {}',
  '      timeout { exit 6 }',
  '    }',
  '  }',
  '  eof {}',
  '  timeout { exit 2 }',
  '}',
  'catch wait result',
  'exit [lindex $result 3]',
  '',
].join('\n')

interface ForegroundDaemon {
  start(): Promise<void>
  stop(): Promise<void>
}

/**
 * The platform's hand-started daemon, or nothing when the service runs it.
 * The conversions replace memory.db and the commands only stop and restart a
 * service they installed, so the driver stops a hand-started daemon around
 * each one itself.
 */
function foregroundDaemon(platform: SmokePlatform, world: SmokeWorld): ForegroundDaemon {
  let running: { stop(): Promise<void> } | null = null
  return {
    async start() {
      if (platform.foregroundDaemon === undefined || running !== null) return
      running = await platform.foregroundDaemon(world)
    },
    async stop() {
      const handle = running
      running = null
      await handle?.stop()
    },
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function encryptedLine(platform: SmokePlatform): RegExp {
  return new RegExp(`^database: encrypted \\(${escapeRegExp(platform.keyStoreLabel)} db-key present\\)`, 'm')
}

/**
 * Runs status in a fresh empty home before anything is installed. status
 * loads the installer's modules, which a compiled program can fail to finish
 * loading (an import of the entry module spins forever) while the same code
 * run from source works; this catches that in seconds instead of after
 * install's full limit. Only finishing matters: the exit code of status in an
 * empty home is not part of the check.
 */
async function probeCompiledStatus(ctx: Run): Promise<void> {
  const home = join(ctx.world.root, 'probe-home')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const probe: SmokeWorld = { ...ctx.world, home, dataDir: join(home, '.kinfold'), env: { ...ctx.world.env, HOME: home } }
  try {
    await ctx.kinfold(probe, ['status'], undefined, PROBE_TIMEOUT_MS)
  } catch (error: unknown) {
    if (!(error instanceof SmokeError) || error.step !== 'timeout') throw error
    throw new SmokeError('compiled', `status in an empty home did not finish in ${PROBE_TIMEOUT_MS / 1000} s; the compiled program never finished loading its modules (a module that imports src/controllers/cli/kinfold.ts spins it)\n${error.message}`)
  }
}

const DETACHED_INSTALL_TIMEOUT_MS = 300_000

/**
 * What an automatic update does on Windows, short of the download: a process
 * started the way the daemon starts its updater (detached, hidden, no
 * console) runs the program's `install --yes` with a hidden window, and that
 * install runs its own commands (schtasks, powershell) hidden too. No runner
 * can show whether a window flashed; this shows that hiding them does not
 * stop the install, and that the service and the wiring are intact after it.
 */
async function detachedReinstall(ctx: Run): Promise<void> {
  const { world, kinfold } = ctx
  const step = 'detached install'
  const wrapper = join(world.root, 'detached-install.ts')
  const exitFile = join(world.root, 'detached-install.exit')
  const logFile = join(world.root, 'detached-install.log')
  writeFileSync(wrapper, [
    "import { openSync, writeFileSync } from 'node:fs'",
    'const [program, dataDir, logFile, exitFile] = process.argv.slice(2)',
    "const log = openSync(logFile ?? '', 'a')",
    "const child = Bun.spawn([program ?? '', '--data-dir', dataDir ?? '', 'install', '--yes'], { stdin: 'ignore', stdout: log, stderr: log, windowsHide: true })",
    "writeFileSync(exitFile ?? '', String(await child.exited))",
    '',
  ].join('\n'))
  const plan = detachPlan({ os: 'windows', program: process.execPath, args: [wrapper, world.program, world.dataDir, logFile, exitFile], envVars: world.env })
  if (!plan.ok) throw new SmokeError(step, plan.reason)
  spawnDetached(plan.argv, world.env)
  const deadline = Date.now() + DETACHED_INSTALL_TIMEOUT_MS
  while (!existsSync(exitFile)) {
    if (Date.now() >= deadline) throw new SmokeError(step, `the detached install did not finish in ${DETACHED_INSTALL_TIMEOUT_MS / 1000} s\n${existsSync(logFile) ? cap(readFileSync(logFile, 'utf8')) : 'it wrote no output'}`)
    await Bun.sleep(500)
  }
  const code = readFileSync(exitFile, 'utf8').trim()
  const output = existsSync(logFile) ? readFileSync(logFile, 'utf8') : ''
  if (code !== '0') throw new SmokeError(step, `the detached install exited ${code}\n${cap(output)}`)
  process.stdout.write(`smoke: the detached install exited 0 and wrote ${output.split('\n').length} lines\n`)
  const status = await kinfold(world, ['status'])
  expectOk(step, status)
  expectContains(step, status.stdout, /daemon \/health: up on 127\.0\.0\.1:37811\b/)
  expectContains(step, status.stdout, /^service \(scheduled task\): config present; running: yes/m)
  expectContains(step, status.stdout, /^ {2}claude-code: .*wired: yes/m)
  expectContains(step, status.stdout, /^ {2}opencode: .*wired: yes/m)
}

async function steps(ctx: Run): Promise<void> {
  const { world, platform, kinfold, daemon } = ctx
  process.stdout.write('smoke: install\n')
  const installed = await kinfold(world, [
    'install',
    '--yes',
    '--hosts', 'claude-code,opencode',
    '--observer', 'claude-code=claude-cli:haiku',
    '--observer', 'opencode=claude-cli:haiku',
    '--skip-check',
  ])
  expectOk('install', installed)
  expectContains('install', installed.stdout, 'observer claude-code: claude-cli/haiku (flag)')
  expectContains('install', installed.stdout, 'observer opencode: claude-cli/haiku (flag)')
  const binPath = join(world.dataDir, 'bin', platform.programName)
  if (!existsSync(binPath)) throw new SmokeError('install', `${binPath} was not installed`)
  await daemon.start()

  process.stdout.write('smoke: status\n')
  const status = await kinfold(world, ['status'])
  expectOk('status', status)
  expectContains('status', status.stdout, /daemon \/health: up on 127\.0\.0\.1:37811\b/)
  expectContains('status', status.stdout, /^ {2}claude-code: .*wired: yes/m)
  expectContains('status', status.stdout, /^ {2}opencode: .*wired: yes/m)
  expectContains('status', status.stdout, encryptedLine(platform))
  for (const line of platform.statusLines?.(world) ?? []) expectContains('status', status.stdout, line)

  if (platform.servicePriorityProblem !== undefined) {
    process.stdout.write('smoke: service priority\n')
    const problem = platform.servicePriorityProblem(world.env)
    if (problem !== null) throw new SmokeError('service priority', problem)
  }

  if (platform.commandInNewShell !== undefined) {
    process.stdout.write('smoke: kinfold command in a new shell\n')
    expectContains('kinfold command', status.stdout, /^kinfold command: /m)
    const answered = await platform.commandInNewShell(world)
    expectOk('kinfold command', answered)
    // The version this build printed at the start: the command must be this program, not another kinfold on the machine.
    if (!answered.stdout.split(/\r?\n/).some((line) => line.trim() === ctx.version)) {
      throw new SmokeError('kinfold command', `a new shell ran kinfold --version and did not get ${ctx.version}\n${describe(answered)}`)
    }
  }

  if (platform.name === 'windows') {
    process.stdout.write('smoke: install from a detached process with no console\n')
    await detachedReinstall(ctx)
  }

  process.stdout.write('smoke: hook\n')
  const hook = await kinfold(world, ['hook', '--host', 'claude-code'], `${JSON.stringify({
    session_id: `smoke-${world.marker}`,
    cwd: world.project,
    hook_event_name: 'Stop',
    last_assistant_message: `The compiled program carried ${world.marker} through the hook into memory.`,
  })}\n`)
  expectOk('hook', hook)

  process.stdout.write('smoke: search\n')
  await expectEventStillSearchable(ctx, 'search')

  if (platform.confirmsOwner === true) {
    process.stdout.write('smoke: decrypt over ssh is refused before any dialog\n')
    const refused = await ctx.runOwnerRefusal(world)
    expectContains('owner check', refused.stdout, OWNER_REFUSAL)
    return
  }

  // A new install creates the store encrypted, so decrypt comes first; the
  // pair then covers both conversions and the recovery code.
  process.stdout.write('smoke: decrypt\n')
  await daemon.stop()
  const decrypted = await ctx.runConversion(world, 'decrypt')
  expectOk('decrypt', decrypted)
  await daemon.start()
  const afterDecrypt = await kinfold(world, ['status'])
  expectOk('decrypt', afterDecrypt)
  expectContains('decrypt', afterDecrypt.stdout, /daemon \/health: up on 127\.0\.0\.1:37811\b/)
  expectContains('decrypt', afterDecrypt.stdout, /^database: plaintext/m)
  await expectEventStillSearchable(ctx, 'decrypt')

  process.stdout.write('smoke: encrypt\n')
  await daemon.stop()
  const encrypted = await ctx.runConversion(world, 'encrypt')
  if (encrypted.code !== 0) throw new SmokeError('encrypt', `encrypt did not finish (expect exit ${encrypted.code})`)
  await daemon.start()
  const afterEncrypt = await kinfold(world, ['status'])
  expectOk('encrypt', afterEncrypt)
  expectContains('encrypt', afterEncrypt.stdout, /daemon \/health: up on 127\.0\.0\.1:37811\b/)
  expectContains('encrypt', afterEncrypt.stdout, encryptedLine(platform))
  await expectEventStillSearchable(ctx, 'encrypt')
}

interface Cleanup {
  problems: string[]
}

async function cleanup(ctx: Run, installStarted: boolean, uninstalled: boolean): Promise<Cleanup> {
  const { world } = ctx
  const problems: string[] = []
  try {
    await ctx.daemon.stop()
  } catch (error: unknown) {
    problems.push(`the foreground daemon could not be stopped (${error instanceof Error ? error.message : String(error)})`)
  }
  if (installStarted && !uninstalled) {
    try {
      const result = await ctx.kinfold(world, ['uninstall'])
      if (result.code !== 0) problems.push(`uninstall exited ${result.code}\n${describe(result)}`)
    } catch (error: unknown) {
      problems.push(`uninstall could not run (${error instanceof Error ? error.message : String(error)})`)
    }
  }
  try {
    rmSync(world.root, { recursive: true, force: true })
  } catch (error: unknown) {
    problems.push(`the temporary folder could not be removed (${error instanceof Error ? error.message : String(error)})`)
  }
  return { problems }
}

export async function smoke(programPath: string, platform: SmokePlatform, deps: SmokeDeps = {}): Promise<void> {
  const env = deps.env ?? process.env
  const program = resolve(programPath)
  if (!existsSync(program)) throw new SmokeError('setup', `${program} does not exist`)
  const home = homeForSmoke(env)
  const root = mkdtempSync(join(tmpdir(), 'kinfold-smoke-'))
  const projectRoot = join(root, 'project')
  const fakeBin = join(root, 'bin')
  mkdirSync(projectRoot, { recursive: true, mode: 0o700 })
  // The daemon resolves the hook event's cwd from the payload, while the MCP
  // server resolves its own process.cwd(). On macOS the temporary directory is
  // a symlink, so the kernel reports the real path to the child; the payload
  // and the child must name the same project or the search misses the event.
  const project = realpathSync(projectRoot)
  const world: SmokeWorld = {
    program,
    root,
    home,
    project,
    dataDir: join(home, '.kinfold'),
    fakeBin,
    env: childEnvironment(home, fakeBin, platform),
    marker: `smokeevent${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
  }
  const ctx: Run = {
    world,
    platform,
    kinfold: deps.kinfold ?? kinfold,
    runConversion: deps.runConversion ?? platform.runConversion?.bind(platform) ?? runPty,
    runOwnerRefusal: deps.runOwnerRefusal ?? runRemoteDecrypt,
    daemon: foregroundDaemon(platform, world),
    version: '',
  }

  let installStarted = false
  let uninstalled = false
  let failure: unknown = null
  try {
    const version = await ctx.kinfold(world, ['--version'])
    expectOk('version', version)
    const release = version.stdout.trim()
    ctx.version = release
    if (release !== '0.0.0-dev' && (env.KINFOLD_RELEASE_SUMS_URL ?? '') === '') {
      throw new SmokeError('setup', `${release} needs KINFOLD_RELEASE_SUMS_URL; the self-check must read the release SHA256SUMS`)
    }
    // These guards run before anything is installed, so a busy port or an
    // existing agent stops the smoke without touching the machine, and the
    // cleanup in the failure path never runs uninstall against them.
    ensurePortFree(deps.port ?? DEFAULT_PORT)
    if (platform.serviceLoaded(world.env)) throw new SmokeError('setup', `the ${platform.name} service is already loaded; the smoke will not take over an existing install`)
    process.stdout.write('smoke: compiled status probe\n')
    await probeCompiledStatus(ctx)
    const realClaude = Bun.which('claude', { PATH: env.PATH ?? '' })
    if (platform.writeObserverShim !== undefined) await platform.writeObserverShim(world, realClaude)
    else writeObserverShim(world, realClaude)

    installStarted = true
    await steps(ctx)

    process.stdout.write('smoke: uninstall\n')
    await ctx.daemon.stop()
    const result = await ctx.kinfold(world, ['uninstall'])
    expectOk('uninstall', result)
    uninstalled = true
    const binPath = join(world.dataDir, 'bin')
    if (existsSync(binPath)) throw new SmokeError('uninstall', `${binPath} is still there`)
    for (const file of platform.serviceFiles(home)) {
      if (existsSync(file)) throw new SmokeError('uninstall', `${file} is still there`)
    }
    if (platform.serviceLoaded(world.env)) throw new SmokeError('uninstall', `the ${platform.name} service is still loaded`)
    const leftovers = (await platform.commandLeftovers?.(world)) ?? []
    if (leftovers.length > 0) throw new SmokeError('uninstall', `uninstall left the kinfold command behind: ${leftovers.join('; ')}`)
  } catch (error: unknown) {
    failure = error
  } finally {
    const cleaned = await cleanup(ctx, installStarted, uninstalled)
    if (cleaned.problems.length > 0) {
      if (failure === null) failure = new SmokeError('cleanup', cleaned.problems.join('; '))
      else process.stderr.write(`smoke: cleanup also failed: ${cleaned.problems.join('; ')}\n`)
    }
  }
  if (failure !== null) throw failure
}

async function main(): Promise<void> {
  const program = process.argv[2]
  if (program === undefined || program === '') {
    process.stderr.write('usage: bun tools/smoke.ts <program path>\n')
    process.exit(1)
  }
  try {
    await smoke(program, await loadSmokePlatform(currentPlatform().os))
    process.stdout.write('smoke ok\n')
  } catch (error: unknown) {
    if (error instanceof SmokeError) process.stderr.write(`smoke failed at ${error.step}: ${error.message}\n`)
    else process.stderr.write(`smoke failed: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
}

if (import.meta.main) await main()
