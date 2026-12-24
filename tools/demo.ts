// The program behind the terminal recordings (assets/*.tape). It is a small
// shell that understands `kinfold install`, `status`, `key show-recovery`,
// `backup <file>`, `restore <file>`, `central serve|join|devices` and `clear`, and runs them in this process over the installer's test world: a temp HOME and
// data folder, a scripted launchctl, an in-memory keychain, scripted `claude`
// and `opencode` commands, and a daemon started in this process on a free
// loopback port. A real install would load a LaunchAgent, write Keychain
// entries and take port 37811, none of which a throwaway HOME isolates, so
// the recording never runs one. What is drawn is the real wizard, the real
// plan and the real status, on the real renderer.
//
// It refuses to start unless its world sits under KINFOLD_DEMO_ROOT, a folder
// the tape makes with mktemp. The world has this machine's platform and
// architecture and the pinned sqlite-vec build from .cache/vec0 (put there by
// `bun tools/fetch-vec0.ts`), so status reads as it does on a real machine.
//
// For pairing, `pair-setup` makes a hub and a second device, `mini` and `laptop`
// move between them, a fake Tailscale stands in for the tailnet and the hub
// listens on loopback.
//
// For the handoff, `handoff-setup` installs with Claude Code and Codex, and
// `claude` and `codex` switch to a stand-in prompt for that agent. No agent and
// no model runs: a typed line is sent to Kinfold's real hook for that agent,
// and the summary the observer would write from Claude Code's turn is written
// by this program.
//
// Two commands are the recording's own: `setup` installs off camera and puts
// three invented memories in the store, and `new-mac` swaps in a second, freshly installed world that has
// only the backup file from the first.
//
// Some things are for the camera, and nothing else differs from a real run:
// the version is stamped from KINFOLD_DEMO_VERSION the way a release build
// stamps it; each step of the plan is held for a moment, so the bar can be
// seen on a machine where the fakes answer at once; the recovery code is typed
// by this program, since a tape cannot read it off the screen; and the
// throwaway folder is shown as `~`; and `status` reports the keychain items as
// locked to Kinfold, as an installed program locks them, since bun run from a
// checkout cannot.

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { hostname, userInfo } from 'node:os'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import '../test/preload'

const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+-]*$/
const version = process.env.KINFOLD_DEMO_VERSION ?? ''
if (VERSION_PATTERN.test(version)) {
  Bun.plugin({
    name: 'demo-version',
    setup(build) {
      build.onLoad({ filter: /[\\/]src[\\/]system[\\/]version\.ts$/ }, () => ({ contents: `export const VERSION = '${version}'\n`, loader: 'ts' }))
    },
  })
}

// Pairing names the device after the real machine, which a recording must not show.
Bun.plugin({
  name: 'demo-device-name',
  setup(build) {
    build.onLoad({ filter: /[\\/]controllers[\\/]central[\\/]client\.ts$/ }, async ({ path }) => {
      const source = await Bun.file(path).text()
      const named = source.replace('input.deviceName ?? hostname()', "input.deviceName ?? 'laptop'")
      if (named === source) throw new Error('demo: central/client.ts no longer names the device from hostname(); update tools/demo.ts')
      return { contents: named, loader: 'ts' }
    })
  },
})

/** Names of this machine and its user: nothing drawn may contain one. */
const PRIVATE_NAMES = [hostname(), hostname().split('.')[0] ?? '', userInfo().username].filter((name) => name.length > 2)

const STEP_HOLD_MS = 110
const TYPE_DELAY_MS = 1_400
const KEY_INTERVAL_MS = 90
const CODE_KEY_INTERVAL_MS = 25
const DEMO_PROJECT = 'github.com/example/shop'
const DEMO_MEMORIES = [
  'Bun 1.4.4 is pinned; newer versions break the build',
  'Deploys go to the staging tag before production',
  'The payments API allows 60 requests a minute',
]
const CODE = /(?:[0-9A-Z]{5}-){10}[0-9A-Z]{5}/
const PLUGIN_BUNDLE = '// Kinfold OpenCode plugin (recording stand-in)\nexport default {}\n'

function fail(message: string): never {
  process.stderr.write(`demo: ${message}\n`)
  process.exit(1)
}

/** A free loopback port, so the daemon never asks for 37811. */
function freePort(): number {
  const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
  const port = server.port
  server.stop(true)
  return port
}

const root = process.env.KINFOLD_DEMO_ROOT ?? ''
if (root === '' || !resolve(root).includes('kinfold-demo')) fail('KINFOLD_DEMO_ROOT must name the throwaway folder the tape made')
// The world makes its folders under the temp folder, which is the tape's throwaway one.
process.env.TMPDIR = root
// The daemon runs in this process and would ask GitHub for the newest release once it has a real version; a recording reaches no network.
process.env.KINFOLD_NO_UPDATE_CHECK = '1'
// The daemon opens the encrypted store through test/preload's library override, which is read only under NODE_ENV=test.
process.env.NODE_ENV = 'test'

const { createWorld, fakeService, startWorldDaemon } = await import('../src/controllers/tests/install/test-support')
const { runHook } = await import('../src/controllers/cli/hook')
const { parseCentralArgs, runCentralCommand } = await import('../src/controllers/central/cli')
const { install } = await import('../src/controllers/install/install')
const { status } = await import('../src/controllers/install/status')
const { installedProgramPath } = await import('../src/resources/install-plan/entry')
const { runFramed } = await import('../src/controllers/install/prompt/frame')
const { createClackPrompts } = await import('../src/controllers/install/prompt/clack')
const { fakeTerminal } = await import('../src/controllers/tests/install/prompt/fake-terminal')
const { vec0Path } = await import('../src/resources/vectors/extension')
const { vec0AssetFor } = await import('../src/resources/vectors/vec0-release')
const { runBackupCommand } = await import('../src/controllers/install/backup-cli')
const { runKeyCommand } = await import('../src/controllers/install/encrypt')
const { keyStoreOf } = await import('../src/controllers/install/key-store-choice')
const { openStore } = await import('../src/resources/store/db')
const { dbKeyStoreOf } = await import('../src/resources/sqlite/keys')
const { seedMcpObservation, seedMcpSession } = await import('../src/controllers/tests/mcp/test-support')

/** The newest recovery code shown, kept across machines: the second one is asked for the first one's. */
let code = ''
/** The hub's one-time pairing code, read off its own output. */
let invite = ''

/** The real renderer, with the two things a recording needs: a bar that can be seen, and the code's tail typed. */
function recordingPrompts() {
  const real = createClackPrompts()
  const typed = (text: string, interval: number) => {
    const input = new PassThrough()
    ;[...text, '\r'].forEach((key, index) => setTimeout(() => input.write(key), TYPE_DELAY_MS + index * interval))
    return createClackPrompts({ input, output: process.stdout })
  }
  return {
    ...real,
    say(line: string) {
      code = CODE.exec(line)?.[0] ?? code
      real.say(line)
    },
    text(question: string, initial: string, validate?: (value: string) => string | null) {
      if (!question.startsWith('Type the last two groups') || code === '') return real.text(question, initial, validate)
      return typed(code.split('-').slice(-2).join('-'), KEY_INTERVAL_MS).text(question, initial, validate)
    },
    password(question: string) {
      if (question.startsWith('Code from the hub') && invite !== '') return typed(invite, KEY_INTERVAL_MS).password(question)
      if (!question.startsWith('Recovery code') || code === '') return real.password(question)
      return typed(code, CODE_KEY_INTERVAL_MS).password(question)
    },
    progress(total: number) {
      const bar = real.progress(total)
      return { ...bar, step: (label: string) => (bar.step(label), Bun.sleepSync(STEP_HOLD_MS)) }
    },
  }
}

const assets = {
  sqlite3mc: { bytes: async () => new Uint8Array(), sha256: 'sqlite3mc-sha', sourceSha256: 'source-sha' },
  vec0: { bytes: async () => new Uint8Array(), sha256: 'vec0-sha' },
  dashboardFile: () => null, dashboardNames: () => [],
  opencodePlugin: async () => PLUGIN_BUNDLE,
  kiloPlugin: async () => PLUGIN_BUNDLE,
}

/** One fake Mac with Kinfold's program already in place, as it is when an installed kinfold runs install. */
function createMachine(options: { codex?: boolean } = {}) {
  const port = freePort()
  let home = ''
  const world = createWorld({
    claudeVersion: '2.1.325 (Claude Code)',
    opencodeVersion: 'opencode v2.2.5',
    ...(options.codex === true ? { codexVersion: 'codex-cli 0.120.0' } : {}),
    keychainRefs: ['openrouter'],
    daemonPort: port,
    daemonVectors: true,
    // `claude mcp add-json` writes the entry into ~/.claude.json, as the real command does.
    commandOverride: (argv) => {
      // The disk check is a per-machine fact the world has no answer for; the recording says what most Macs say.
      if (argv[0] === '/usr/bin/fdesetup') return { exitCode: 0, stdout: 'FileVault is On.\n' }
      if (argv[0] !== 'claude' || argv[1] !== 'mcp' || argv[2] !== 'add-json') return undefined
      writeFileSync(join(home, '.claude.json'), `${JSON.stringify({ mcpServers: { [argv[5] as string]: JSON.parse(argv[6] as string) } }, null, 2)}\n`)
      return { exitCode: 0, stdout: '' }
    },
  })
  home = world.home
  if (!resolve(home).startsWith(resolve(root)) || !home.includes('sam-install-')) fail(`${home} is not under the throwaway folder; nothing was run`)

  const program = join(world.root, 'kinfold-build')
  const binPath = installedProgramPath(world.dataDir, world.env.platform)
  writeFileSync(program, 'kinfold program\n', { mode: 0o755 })
  mkdirSync(dirname(binPath), { recursive: true, mode: 0o700 })
  writeFileSync(binPath, 'kinfold program\n', { mode: 0o755 })
  writeFileSync(join(home, '.zshrc'), 'export EDITOR=vim\n')

  // The world is this machine's own platform and architecture, so status reads as it does on a real one. Its
  // sqlite-vec build is the pinned one, put in place from .cache the way a release build carries it, so the
  // install downloads nothing and the daemon loads it.
  const vec0 = vec0AssetFor(world.env.platform, process.arch)
  const cachedVec0 = vec0 === null ? null : join(import.meta.dir, '..', '.cache', 'vec0', vec0.member)
  if (cachedVec0 === null || !existsSync(cachedVec0)) fail('the pinned sqlite-vec build is not in .cache/vec0; run `bun tools/fetch-vec0.ts` first')
  mkdirSync(dirname(vec0Path(world.dataDir, world.env.platform)), { recursive: true, mode: 0o700 })
  copyFileSync(cachedVec0, vec0Path(world.dataDir, world.env.platform))

  const env = {
    ...world.env,
    mode: { kind: 'program' as const, binPath },
    arch: process.arch,
    pathEnv: '/usr/bin:/bin',
    envVars: { SHELL: '/bin/zsh' },
    portFree: async () => true,
    terminal: fakeTerminal([]),
    promptsFor: recordingPrompts,
    io: { ...world.env.io, interactive: true, printsToTerminal: true },
    out: (line: string) => void process.stdout.write(`${line}\n`),
  }
  return { world, env, port, program }
}

type Machine = ReturnType<typeof createMachine>

let machine = createMachine()
let prompt = '$ '

/** The throwaway folders are shown as `~`: their names are noise, and they differ on every take. */
const write = process.stdout.write.bind(process.stdout)
process.stdout.write = ((chunk: string | Uint8Array, ...rest: never[]) => {
  if (typeof chunk !== 'string') return write(chunk, ...rest)
  invite = /Code: (KF-[0-9A-Z-]+)/.exec(chunk)?.[1] ?? invite
  if (PRIVATE_NAMES.some((each) => chunk.toLowerCase().includes(each.toLowerCase()))) fail('the output held the name of this machine or its user; nothing more is drawn')
  const folders = [machine.world.cwd, machine.world.home].flatMap((folder) => [realpathSync.native(folder), folder])
  return write(folders.reduce((text, folder) => text.replaceAll(folder, '~'), chunk), ...rest)
}) as typeof process.stdout.write

function installFlags(current: Machine, yes: boolean) {
  return { yes, dryRun: false, skipCheck: false, replaceCredential: false, credentialStdin: false, flags: [], hosts: null, takeover: false, port: current.port, programSource: current.program, opencodeAssets: assets }
}

/** A terminal opened after the install has ~/.local/bin on PATH; the next command runs in one. */
function withLocalBin(current: Machine): void {
  current.env = { ...current.env, pathEnv: `${current.env.pathEnv}:${join(current.world.home, '.local', 'bin')}` }
}

function seed(): void {
  const { env } = machine
  const store = openStore(env.dataDir, { keys: dbKeyStoreOf(keyStoreOf(env)) })
  try {
    const session = seedMcpSession(store, DEMO_PROJECT, 'claude-code', 'demo-session')
    DEMO_MEMORIES.forEach((title, index) => seedMcpObservation(store, { projectKey: DEMO_PROJECT, sessionId: session, title, at: Date.now() - index * 60_000 }))
  } finally {
    store.db.close()
  }
}

/** The env of a command run off camera: nothing is drawn, and each line goes to `out`. */
function quietly(current: Machine, out: (line: string) => void) {
  return { ...current.env, out, io: { ...current.env.io, interactive: false, printsToTerminal: false } }
}

async function quietInstall(current: Machine): Promise<void> {
  const lines: string[] = []
  if ((await install(quietly(current, (line) => void lines.push(line)), installFlags(current, true))) !== 0) fail(`the quiet install failed:\n${lines.join('\n')}`)
  withLocalBin(current)
}

/** A Mac in use, ready off camera: installed, with memories, and `code` holding its recovery code. */
async function setup(): Promise<void> {
  await quietInstall(machine)
  // It prints a secret, so it wants a terminal: the machine's own env, with the output captured.
  await runKeyCommand({ ...machine.env, out: (line: string) => void (code = CODE.exec(line)?.[0] ?? code) }, 'show-recovery')
  if (code === '') fail('no recovery code was shown, so there is nothing to type at restore')
  seed()
}

/** The new Mac: only the backup files come across, and Kinfold is installed with the defaults before the shell returns. */
async function newMac(): Promise<void> {
  const old = machine
  const backups = readdirSync(old.world.cwd).filter((name) => name.endsWith('.kfb')).map((name) => ({ name, bytes: readFileSync(join(old.world.cwd, name)) }))
  await old.world.cleanup()
  const next = createMachine()
  for (const { name, bytes } of backups) writeFileSync(join(next.world.cwd, name), bytes, { mode: 0o600 })
  await quietInstall(next)
  machine = next
  prompt = 'new-mac $ '
}

/** The tailnet, faked: two machines of one user, the hub reachable on loopback. */
const HUB_NAME = 'mini.tail1234.ts.net'
const DEVICE = { userId: '42', loginName: 'me', nodeId: 'nLAPTOP', nodeName: 'laptop', tags: [] }
const tailscale = {
  self: async () => ({ identity: { ...DEVICE, nodeId: 'nHUB', nodeName: 'mini' }, addresses: ['127.0.0.1'], dnsName: HUB_NAME }),
  whois: async () => DEVICE,
}
let pair = null as { mini: Machine; laptop: Machine; port: number } | null

/** What `central` needs of a machine: a service it can restart without launchd, and the real clock, which invites expire by. */
function forPairing(current: Machine): void {
  current.env = { ...current.env, service: { ...fakeService({ running: true }), label: 'LaunchAgent' }, now: Date.now }
}

/** Two installed Macs, off camera; the hub's daemon is started again with its tailnet listener. */
async function pairSetup(): Promise<void> {
  const mini = machine
  await quietInstall(mini)
  const laptop = createMachine()
  await quietInstall(laptop)
  await mini.world.launchd.daemon?.stop()
  const daemon = startWorldDaemon(mini.world, mini.env.dataDir, { central: { mode: { role: 'hub', port: 0 }, tailscale, allowLoopback: true } })
  mini.world.launchd.daemon = daemon
  await daemon.central.hub?.ready
  forPairing(mini)
  forPairing(laptop)
  pair = { mini, laptop, port: Number(daemon.central.hub?.state().listening?.split(':').at(-1)) }
  prompt = 'mini $ '
}

async function central(args: string[]): Promise<void> {
  const parsed = parseCentralArgs(['central', ...args])
  if (pair === null || parsed === null || !parsed.ok) return void process.stdout.write('demo: run pair-setup, then central serve, join or devices\n')
  // The hub listens on loopback and a free port, not the tailnet and 37812, so the join is pointed there.
  const value = parsed.value.command === 'join' ? { ...parsed.value, hub: '127.0.0.1', port: pair.port } : parsed.value
  await runFramed(machine.env, 'central', (framed) => runCentralCommand(framed, value, { tailscale, allowLoopback: true }))
}

type Agent = 'claude' | 'codex'
const HOSTS = { claude: 'claude-code', codex: 'codex' } as const
let agent: Agent | null = null

/** The project both stand-in agents work in; its folder name is what the recall line calls it. */
const project = () => join(machine.world.cwd, 'shop')

async function handoffSetup(): Promise<void> {
  await machine.world.cleanup()
  machine = createMachine({ codex: true })
  await quietInstall(machine)
  mkdirSync(project(), { recursive: true })
}

/** What the observer would keep from the turn, written here because no model runs. */
function remember(title: string): void {
  const { env } = machine
  const store = openStore(env.dataDir, { keys: dbKeyStoreOf(keyStoreOf(env)) })
  try {
    const projectKey = project()
    const session = seedMcpSession(store, projectKey, 'claude-code', 'demo-claude')
    seedMcpObservation(store, { projectKey, sessionId: session, title, at: Date.now() - 1_000 })
  } finally {
    store.db.close()
  }
}

/** One event as the agent's hook receives it on stdin, with the fields the recorded payloads in test/fixtures carry. */
async function hook(who: Agent, event: string, extra: Record<string, string>): Promise<string | null> {
  const payload = { hook_event_name: event, session_id: `demo-${who}-session`, cwd: project(), transcript_path: join(machine.world.home, `${who}.jsonl`), model: 'demo', permission_mode: 'default', turn_id: 'demo-turn', ...extra }
  return runHook(JSON.stringify(payload), machine.env.dataDir, (line) => void process.stderr.write(`${line}\n`), {}, {}, HOSTS[who])
}

/** The line the hook would show the person; what it gives the model is not drawn. */
function show(output: string | null): void {
  const shown: unknown = output === null ? null : (JSON.parse(output) as { systemMessage?: unknown }).systemMessage
  if (typeof shown === 'string') process.stdout.write(`${shown}\n`)
}

/** The stand-in agent opening, as the real one does: its session-start hook runs, and Codex shows what it recalled. */
async function open(who: Agent): Promise<void> {
  const output = await hook(who, 'SessionStart', { source: 'startup' })
  agent = who
  prompt = `${who}> `
  process.stdout.write('\u001b[1A\u001b[2K')
  if (who === 'codex') show(output)
}

/** One prompt to the stand-in agent, through Kinfold's real hook. */
async function ask(who: Agent, text: string): Promise<void> {
  await hook(who, 'UserPromptSubmit', { prompt: text })
  if (who === 'claude') remember(text)
}

async function run(command: string): Promise<void> {
  const [name, verb, argument] = command.split(' ')
  if (command === 'claude' || command === 'codex') {
    await open(command)
  } else if (agent !== null && command !== '' && command !== 'clear' && !command.startsWith('#')) {
    await ask(agent, command)
  } else if (command === 'handoff-setup') {
    await handoffSetup()
  } else if (command === 'clear') {
    process.stdout.write('\u001b[2J\u001b[3J\u001b[H')
  } else if (command === 'setup') {
    await setup()
  } else if (command === 'pair-setup') {
    await pairSetup()
  } else if ((command === 'mini' || command === 'laptop') && pair !== null) {
    machine = pair[command]
    prompt = `${command} $ `
    process.stdout.write('\u001b[1A\u001b[2K')
  } else if (name === 'kinfold' && verb === 'central') {
    await central(command.split(' ').slice(2))
  } else if (command === 'new-mac') {
    await newMac()
  } else if (command === 'kinfold install') {
    if ((await install(machine.env, installFlags(machine, false))) === 0) withLocalBin(machine)
  } else if (command === 'kinfold status') {
    const keychain = { ...machine.env.keychain, locks: true, setInteraction: () => {}, trustsOnlySelf: () => true }
    await runFramed({ ...machine.env, keychain }, 'status', (framed) => status(framed))
  } else if (command === 'kinfold key show-recovery') {
    await runFramed(machine.env, 'key show-recovery', (framed) => runKeyCommand(framed, 'show-recovery'))
  } else if (name === 'kinfold' && (verb === 'backup' || verb === 'restore') && argument !== undefined) {
    await runFramed(machine.env, verb, (framed) => runBackupCommand(framed, { command: verb, file: argument }))
  } else if (command !== '' && !command.startsWith('#')) {
    process.stdout.write('demo: this recording runs kinfold install, status, key show-recovery, backup, restore and clear\n')
  }
}

function readLine(): Promise<string | null> {
  return new Promise((done) => {
    const reader = createInterface({ input: process.stdin, output: process.stdout, terminal: true })
    let answered = false
    reader.question(prompt, (line) => {
      answered = true
      reader.close()
      done(line.trim())
    })
    reader.on('close', () => {
      if (!answered) done(null)
    })
  })
}

for (;;) {
  const line = await readLine()
  if (line === null || line === 'exit') break
  await run(line)
}
for (const each of new Set([machine, ...(pair === null ? [] : [pair.mini, pair.laptop])])) await each.world.cleanup()
process.exit(0)
