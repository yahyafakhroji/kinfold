// `kinfold <command>` (also `bun run kinfold`). One program serves every role:
// `hook`, `mcp`, `daemon` and `observe` start the programs that hosts wire up,
// while `install|uninstall|status`, the data-control commands
// `size|retention|scan|findings|purge` (src/controllers/data-control/cli.ts), `dashboard`
// (src/controllers/dashboard/cli.ts), `backup|restore` (src/controllers/install/backup-cli.ts) and the
// `key` family stay in this process.
//
// Only the store location is read here at startup. Each command's modules are
// imported when that command runs, so a hook pays for the hook alone and never
// the installer, keychain or sqlite build. `--data-dir` is read from the whole
// argv and removed before the command runs: it is the path every command then
// resolves, so nothing can fall back to another store mid-run.

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { Parsed } from '../../resources/context/types'
import { envName, readEnv } from '../../system/env-names'
import type { InstallEnv } from '../../resources/install-plan/env'
import type { InstallMode } from '../../resources/install-plan/entry'
import { requireDirect } from '../../system/http/direct'
import { currentPlatform } from '../../system/platform/platform'
import { DAEMON_INFO_FILE, DB_FILE, resolveDataDir, resolveInstallDataDir } from '../../resources/store/data-dir'
import { VERSION } from '../../system/version'
import { envForDataDir } from './data-dir-env'

/** Grok CLI sets it for every hook it runs, and only there (docs.grok.com, user guide "Hooks", read 2026-12-27). */
const GROK_HOOK_ENV = 'GROK_HOOK_EVENT'

/** Repeated rather than imported from the installer, which the hook path must not load. */
const EXIT_FAILED = 1
const EXIT_USAGE = 2
/** 128 + SIGINT, as a shell reports a Ctrl-C. */
export const EXIT_CANCELLED = 130
/** SIGHUP is the terminal closing. */
const DASHBOARD_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGHUP', 'SIGTERM']

export type SubcommandName = 'hook' | 'mcp' | 'daemon' | 'observe'

/** The four entry points that run another program in this one. */
export interface SubcommandRunners {
  hook(argv: readonly string[]): Promise<void>
  mcp(argv: readonly string[]): Promise<void>
  daemon(argv: readonly string[]): Promise<void>
  observe(argv: readonly string[]): Promise<void>
}

const SUBCOMMANDS: readonly SubcommandName[] = ['hook', 'mcp', 'daemon', 'observe']

function isSubcommand(value: string | undefined): value is SubcommandName {
  return value !== undefined && (SUBCOMMANDS as readonly string[]).includes(value)
}

async function loadSubcommand(name: SubcommandName): Promise<SubcommandRunners[SubcommandName]> {
  switch (name) {
    case 'hook': return (await import('./hook')).runHookCli
    case 'mcp': return (await import('../mcp/server')).runMcpServer
    case 'daemon': return (await import('../daemon/main')).runDaemon
    case 'observe': return (await import('../../resources/observer/once')).runObserveOnce
  }
}

const isHelpFlag = (arg: string): boolean => arg === '--help' || arg === '-h'

export interface GlobalArgs {
  /** Set by `--data-dir`; wins over KINFOLD_DATA_DIR and SAM_DATA_DIR. */
  dataDir: string | null
  version: boolean
  /** Set by `--plain`: print lines, as a script reads them, even on a terminal. */
  plain: boolean
  /** The command and its arguments, with the global flags removed. */
  argv: string[]
}

/**
 * Reads the global flags wherever they appear, so a hook or a daemon can take
 * `--data-dir` after its name too. The rest keeps its order and reaches the
 * command untouched.
 */
export function parseGlobalArgs(argv: readonly string[]): Parsed<GlobalArgs> {
  let dataDir: string | null = null
  let version = false
  let plain = false
  const rest: string[] = []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? ''
    if (arg === '--version') {
      version = true
      continue
    }
    if (arg === '--plain') {
      plain = true
      continue
    }
    if (arg === '--data-dir' || arg.startsWith('--data-dir=')) {
      const inline = arg.startsWith('--data-dir=')
      const value = inline ? arg.slice('--data-dir='.length) : argv[index + 1]
      if (value === undefined || value === '') return { ok: false, error: '--data-dir needs a value' }
      if (!isAbsolute(value)) return { ok: false, error: '--data-dir must be an absolute path' }
      if (dataDir !== null) return { ok: false, error: '--data-dir given twice' }
      dataDir = value
      if (!inline) index += 1
      continue
    }
    rest.push(arg)
  }
  return { ok: true, value: { dataDir, version, plain, argv: rest } }
}

/** `embed-check` loads the bundled model and embeds fixed texts; the release smoke runs it on every target. */
export type ExtraRunners = { embedCheck?: () => Promise<number> }

/**
 * `env` is the caller's already-built environment (tests); the real CLI leaves
 * it out, so the modules behind an installer command load only when one runs.
 */
export async function runKinfold(argv: readonly string[], env?: InstallEnv, runners: Partial<SubcommandRunners> & ExtraRunners = {}): Promise<number> {
  const write = env?.out ?? ((line: string): void => {
    process.stdout.write(`${line}\n`)
  })
  const global = parseGlobalArgs(argv)
  if (!global.ok) {
    write(global.error)
    return EXIT_USAGE
  }
  if (global.value.version) {
    write(VERSION)
    return 0
  }
  // Grok runs Claude Code's hooks without their args, so ours arrive as a bare `kinfold` on every event: not a person asking for the installer.
  if (global.value.argv.length === 0 && (process.env[GROK_HOOK_ENV] ?? '') !== '') return 0
  // A bare `kinfold`, and so `npx kinfold`, opens the installer.
  const args = global.value.argv.length === 0 ? ['install'] : global.value.argv
  const name = args[0]
  // Before any command is looked at, so asking how one works never starts it.
  if (args.some(isHelpFlag)) {
    const { USAGE, usageOf } = await import('../install/args')
    const command = args.find((arg) => !isHelpFlag(arg)) ?? ''
    const usage = command === '' || command.startsWith('-') ? USAGE : usageOf(command)
    if (usage !== null) {
      write(usage)
      return 0
    }
  }
  if (name === '__keychain-approve') {
    const [{ runKeychainApprove }, { createSecurityRunner, defaultKeychainApi }] = await Promise.all([import('../update/keychain-approve'), import('../../resources/secrets/stores/keychain')])
    return runKeychainApprove(args.slice(1), defaultKeychainApi(createSecurityRunner(homedir())), write)
  }
  if (name === '__owner-check' && args.length === 2) {
    const { runOwnerCheckChild } = await import('../../resources/secrets/owner-check')
    return runOwnerCheckChild(args[1] ?? '')
  }
  if (name === 'embed-check' && args.length === 1) {
    return (runners.embedCheck ?? (await import('../../resources/vectors/embed-check')).runEmbedCheck)()
  }
  if (isSubcommand(name)) {
    const run = runners[name] ?? (await loadSubcommand(name))
    await withDataDir(global.value.dataDir, () => run(args.slice(1)))
    return 0
  }
  const base = env ?? (await systemEnv(args, global.value.dataDir))
  const located = global.value.dataDir === null ? base : envForDataDir(base, global.value.dataDir)
  // --plain is the terminal taken away: every command then prints what it prints into a pipe.
  const effective = global.value.plain ? { ...located, terminal: null } : located
  const { runFramed } = await import('../install/prompt/frame')
  const { parseArgs, parseBackupArgs, parseDashboardArgs, parseDataArgs, parseKeyArgs, parseWatchArgs } = await import('../install/args')
  const dashboard = parseDashboardArgs(args)
  if (dashboard !== null) {
    if (!dashboard.ok) {
      effective.out(dashboard.error)
      return EXIT_USAGE
    }
    const { runDashboard } = await import('../dashboard/cli')
    // Ctrl-C, a closed terminal and SIGTERM all end the dashboard the same way: its lease is released and its pages are signed out.
    const stop = new AbortController()
    // Kept on until the command returns: a second Ctrl-C, or SIGTERM after SIGHUP, must not kill it before the lease is released.
    const onSignal = (): void => stop.abort()
    for (const signal of DASHBOARD_SIGNALS) process.on(signal, onSignal)
    try {
      return await runFramed(effective, 'dashboard', (env) => runDashboard(env, dashboard.value, { stop: stop.signal }))
    } finally {
      for (const signal of DASHBOARD_SIGNALS) process.off(signal, onSignal)
    }
  }
  const watch = parseWatchArgs(args)
  if (watch !== null) {
    if (!watch.ok) {
      effective.out(watch.error)
      return EXIT_USAGE
    }
    const { runWatch } = await import('../watch/cli')
    // Ctrl-C is how a watch ends, so it stops the loop and the command exits 0 with the frame closed.
    const stop = new AbortController()
    const onInterrupt = (): void => stop.abort()
    process.once('SIGINT', onInterrupt)
    try {
      // JSON lines are for a script reading stdout, so no frame goes around them, even on a terminal.
      if (watch.value.json) return await runWatch(effective, watch.value, { stop: stop.signal })
      return await runFramed(effective, 'watch', (env) => runWatch(env, watch.value, { stop: stop.signal }))
    } finally {
      process.off('SIGINT', onInterrupt)
    }
  }
  const central = await import('../central/cli')
  const centralArgs = central.parseCentralArgs(args)
  if (centralArgs !== null) {
    if (!centralArgs.ok) {
      effective.out(centralArgs.error)
      return EXIT_USAGE
    }
    return runFramed(effective, 'central', (env) => central.runCentralCommand(env, centralArgs.value))
  }
  const hubOnly = await hubOnlyRefusal(effective, args)
  if (hubOnly !== null) return hubOnly
  const key = parseKeyArgs(args)
  if (key !== null) {
    if (!key.ok) {
      effective.out(key.error)
      return EXIT_USAGE
    }
    const { runKeyCommand } = await import('../install/encrypt')
    return runFramed(effective, key.value.command === 'encrypt' || key.value.command === 'decrypt' || key.value.command === 'rekey' ? key.value.command : `key ${key.value.command}`, (env) => runKeyCommand(env, key.value.command))
  }
  const backup = parseBackupArgs(args)
  if (backup !== null) {
    if (!backup.ok) {
      effective.out(backup.error)
      return EXIT_USAGE
    }
    const { runBackupCommand } = await import('../install/backup-cli')
    return runFramed(effective, backup.value.command, (env) => runBackupCommand(env, backup.value))
  }
  const projectCli = args.includes('project') ? await import('./project-cli') : null
  const project = projectCli?.parseProjectArgs(args) ?? null
  if (projectCli !== null && project !== null) {
    if (!project.ok) {
      effective.out(project.error)
      return EXIT_USAGE
    }
    const { runProjectCommand } = projectCli
    return runFramed(effective, 'project', (env) => runProjectCommand(env, project.value))
  }
  const memoryCli = ['remember', 'correct', 'pin', 'unpin'].includes(args[0] ?? '') ? await import('./memory-cli') : null
  const memoryArgs = memoryCli?.parseMemoryArgs(args) ?? null
  if (memoryCli !== null && memoryArgs !== null) {
    if (!memoryArgs.ok) {
      effective.out(memoryArgs.error)
      return EXIT_USAGE
    }
    const { runMemoryCommand } = memoryCli
    return runFramed(effective, args[0]!, (env) => runMemoryCommand(env, memoryArgs.value))
  }
  const pauseCli = args[0] === 'pause' || args[0] === 'resume' ? await import('./pause-cli') : null
  const pauseArgs = pauseCli?.parsePauseArgs(args) ?? null
  if (pauseCli !== null && pauseArgs !== null) {
    if (!pauseArgs.ok) {
      effective.out(pauseArgs.error)
      return EXIT_USAGE
    }
    const { runPauseCommand } = pauseCli
    return runFramed(effective, args[0]!, async (env) => runPauseCommand({ dataDir: env.dataDir, out: env.out }, pauseArgs.value))
  }
  const importCli = args[0] === 'import' ? await import('./import-cli') : null
  const importArgs = importCli?.parseImportArgs(args) ?? null
  if (importCli !== null && importArgs !== null) {
    if (!importArgs.ok) {
      effective.out(importArgs.error)
      return EXIT_USAGE
    }
    const { runImportCommand } = importCli
    return runFramed(effective, 'import', (env) => runImportCommand(env, importArgs.value))
  }
  const data = parseDataArgs(args)
  if (data !== null) {
    if (!data.ok) {
      effective.out(data.error)
      return EXIT_USAGE
    }
    const { runDataCommand } = await import('../data-control/cli')
    return runFramed(effective, data.value.command, (env) => runDataCommand(env, data.value))
  }
  const parsed = parseArgs(args)
  if (!parsed.ok) {
    effective.out(parsed.error)
    return EXIT_USAGE
  }
  const installArgs = parsed.value
  if (installArgs.command === 'status') {
    const { status } = await import('../install/status')
    return runFramed(effective, 'status', (env) => status(env))
  }
  if (installArgs.command === 'update') {
    const { runUpdate } = await import('../update/update')
    return runFramed(effective, 'update', (env) => runUpdate(env, { dryRun: installArgs.dryRun, auto: installArgs.auto, ...(installArgs.staged !== null ? { staged: installArgs.staged } : {}) }))
  }
  if (installArgs.command === 'uninstall') {
    const { uninstall } = await import('../install/uninstall')
    return uninstall(effective, { dryRun: installArgs.dryRun, removeCredentials: installArgs.removeCredentials, removeHmacKeys: installArgs.removeHmacKeys, verbose: installArgs.verbose })
  }
  const { install } = await import('../install/install')
  const { displayChangeOf } = await import('../install/args')
  try {
    const installed = await install(effective, {
      dryRun: installArgs.dryRun,
      yes: installArgs.yes,
      skipCheck: installArgs.skipCheck,
      replaceCredential: installArgs.replaceCredential,
      credentialStdin: installArgs.credentialStdin,
      observerTokenStdin: installArgs.observerTokenStdin,
      takeover: installArgs.takeover,
      hosts: installArgs.hosts,
      flags: installArgs.observers,
      modes: installArgs.observerModes,
      fallbacks: installArgs.observerFallbacks,
      dataDirFlag: global.value.dataDir,
      noEncrypt: installArgs.noEncrypt,
      port: installArgs.port,
      noUpdateCheck: installArgs.noUpdateCheck,
      noAutoUpdate: installArgs.noAutoUpdate,
      autoUpdate: installArgs.autoUpdate,
      ...(installArgs.updates !== null ? { updates: installArgs.updates } : {}),
      ...(installArgs.beta ? { beta: true } : installArgs.noBeta ? { beta: false } : {}),
      display: displayChangeOf(installArgs),
      ...(installArgs.embeddings !== null ? { embeddings: installArgs.embeddings } : {}),
      path: installArgs.path,
      verbose: installArgs.verbose,
    })
    if (installed !== 0 || installArgs.central === null) return installed
    const { offerCentral } = await import('../central/wizard')
    return await offerCentral(effective, { hub: installArgs.central, code: installArgs.centralCode, yes: installArgs.yes, dryRun: installArgs.dryRun })
  } catch (error: unknown) {
    // Ctrl-C or a closed stdin at a question; install has said so and written nothing.
    if (error instanceof Error && error.name === 'PromptCancelled') return EXIT_CANCELLED
    throw error
  }
}

/** The commands that change or remove stored memory on this machine; on a central device they belong to the hub. */
const HUB_ONLY_COMMANDS = new Set(['remember', 'correct', 'pin', 'unpin', 'backup', 'restore', 'import', 'encrypt', 'decrypt', 'rekey', 'key'])

async function hubOnlyRefusal(env: InstallEnv, args: readonly string[]): Promise<number | null> {
  const name = args[0] ?? ''
  if (!HUB_ONLY_COMMANDS.has(name) || (name === 'key' && (args[1] === 'show-recovery' || args[1] === 'resume'))) return null
  const { centralModeOf } = await import('../../resources/central/mode')
  const mode = centralModeOf(env.dataDir)
  if (mode?.role !== 'device') return null
  env.out(`run this on the hub (${mode.hubName}): this device uses central memory. kinfold central leave returns it to its own memory.`)
  return EXIT_FAILED
}

/**
 * Applies `--data-dir` to the process for the duration of a subcommand, so
 * resolveDataDir inside it selects this store and nothing else. Restored
 * afterwards because callers such as tests run more than one command.
 */
async function withDataDir(dataDir: string | null, run: () => Promise<void>): Promise<void> {
  if (dataDir === null) {
    await run()
    return
  }
  const key = envName('DATA_DIR')
  const previous = process.env[key]
  process.env[key] = dataDir
  try {
    await run()
  } finally {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  }
}

/** What tells the program run by hand which folder it was installed into. */
export interface ProgramLocation {
  compiled: boolean
  execPath: string
  /** Whether a folder holds a Kinfold install; default looks for install.json, daemon.json or memory.db. */
  looksInstalled?: (dir: string) => boolean
}

const INSTALL_MARKERS = ['install.json', DAEMON_INFO_FILE, DB_FILE]

function holdsInstall(dir: string): boolean {
  return INSTALL_MARKERS.some((name) => existsSync(join(dir, name)))
}

/**
 * The folder an installed program sits in, <dataDir>/bin/kinfold, when this is
 * a compiled program there and the folder holds an install. A binary copied
 * to /usr/local/bin has no install beside it, so it never claims that folder.
 */
function ownDataDir(program: ProgramLocation): string | null {
  if (!program.compiled) return null
  const name = basename(program.execPath)
  const bin = dirname(program.execPath)
  if ((name !== 'kinfold' && name !== 'kinfold.exe') || basename(bin) !== 'bin') return null
  const dir = dirname(bin)
  return (program.looksInstalled ?? holdsInstall)(dir) ? dir : null
}

/** `install` (and the migration it runs) targets ~/.kinfold; every other command finds a store not yet migrated. */
export function dataDirFor(argv: readonly string[], env: Readonly<Record<string, string | undefined>>, home: string, program?: ProgramLocation): string {
  const global = parseGlobalArgs(argv)
  if (!global.ok) throw new Error(global.error)
  return dataDirForCommand(global.value.argv[0], global.value.dataDir, env, home, program)
}

/**
 * A bare program runs install, so an undefined command targets the install
 * data folder just as the explicit command does. Without --data-dir or
 * KINFOLD_DATA_DIR, an installed program run by hand uses its own folder.
 */
export function dataDirForCommand(command: string | undefined, configured: string | null, env: Readonly<Record<string, string | undefined>>, home: string, program?: ProgramLocation): string {
  const named = configured ?? readEnv(env, 'DATA_DIR')
  const own = named === undefined || named === '' ? (program === undefined ? null : ownDataDir(program)) : null
  if (own !== null) return own
  const effective = configured === null ? env : { ...env, [envName('DATA_DIR')]: configured }
  return command === undefined || command === 'install' ? resolveInstallDataDir(effective, home) : resolveDataDir(effective, home)
}

async function systemEnv(args: readonly string[], configuredDataDir: string | null): Promise<InstallEnv> {
  const [{ createCliRunner, createRunner }, { NO_CREDENTIALS }, { createSecurityRunner, defaultKeychainApi }, { createCommandRunner, createPromptIO }, { installedProgramPath, isCompiledProgram }, { nodeTerminal }, { macOwnerCheck }] = await Promise.all([
    import('../../resources/observer/runners'),
    import('../../resources/secrets/credentials'),
    import('../../resources/secrets/stores/keychain'),
    import('../install/system'),
    import('../../resources/install-plan/entry'),
    import('../install/prompt/terminal'),
    import('../../resources/secrets/owner-check'),
  ])
  const homeDir = homedir()
  const platform = currentPlatform()
  const program = { compiled: isCompiledProgram(), execPath: process.execPath }
  const dataDir = dataDirForCommand(args[0], configuredDataDir, process.env, homeDir, program)
  const unflaggedDataDir = dataDirForCommand(args[0], null, process.env, homeDir, program)
  const pathEnv = process.env.PATH ?? '/usr/bin:/bin'
  const security = createSecurityRunner(homeDir)
  const projectRoot = resolve(import.meta.dir, '..', '..', '..')
  // A compiled program wires hosts to the program installed in the data
  // folder, not to where this copy happens to run; a checkout run keeps
  // pointing bun at the checkout's scripts.
  const mode: InstallMode = isCompiledProgram()
    ? { kind: 'program', binPath: installedProgramPath(dataDir, platform.node) }
    : { kind: 'checkout', bunPath: process.execPath, projectRoot }
  return {
    homeDir,
    dataDir,
    unflaggedDataDir,
    platform: platform.node,
    wsl: platform.wsl,
    mode,
    projectRoot,
    cwd: process.cwd(),
    codexHomeEnv: process.env.CODEX_HOME,
    copilotHomeEnv: process.env.COPILOT_HOME,
    junieHomeEnv: process.env.JUNIE_HOME,
    geminiCliHomeEnv: process.env.GEMINI_CLI_HOME,
    kimiCodeHomeEnv: process.env.KIMI_CODE_HOME,
    grokHomeEnv: process.env.GROK_HOME,
    xdgConfigHomeEnv: process.env.XDG_CONFIG_HOME,
    opencodeConfigDirEnv: process.env.OPENCODE_CONFIG_DIR,
    clineMcpSettingsPathEnv: process.env.CLINE_MCP_SETTINGS_PATH,
    arch: process.arch,
    uid: process.getuid?.() ?? -1,
    pathEnv,
    run: createCommandRunner({ PATH: pathEnv, HOME: homeDir }),
    security,
    keychain: defaultKeychainApi(security),
    // The check runs in a child of this same program; a checkout run passes its script to bun.
    ownerCheck: macOwnerCheck(isCompiledProgram() ? [process.execPath] : [process.execPath, Bun.main]),
    now: Date.now,
    sleep: (ms) => Bun.sleep(ms),
    fetch: (url, init) => fetch(url, init),
    io: createPromptIO(),
    terminal: nodeTerminal(),
    out: (line) => process.stdout.write(`${line}\n`),
    runnerFor: (settings, credentials) => createRunner(settings, { dataDir, credentials, parentEnv: process.env }),
    cliRunnerFor: (settings) => createCliRunner(settings, { dataDir, credentials: NO_CREDENTIALS, parentEnv: process.env }),
    envVars: process.env,
  }
}

/**
 * The commands that may show a keychain dialog: the ones a person runs in a
 * terminal to install, update or work on the key. Everything else (the
 * daemon, MCP, the observer, automatic and dashboard updates, status) runs
 * with dialogs off, so a read macOS wants approved fails at once and is
 * reported, never left waiting on a dialog nobody expects.
 */
export function allowsKeychainDialogs(argv: readonly string[]): boolean {
  const global = parseGlobalArgs(argv)
  if (!global.ok) return false
  const [name, ...rest] = global.value.argv
  if (name === undefined || name === 'install' || name === '__keychain-approve') return true
  if (name === 'update') return !rest.includes('--auto') && !rest.some((arg) => arg === '--staged' || arg.startsWith('--staged='))
  return ['key', 'encrypt', 'decrypt', 'rekey', 'uninstall'].includes(name)
}

/**
 * A hook reads no keychain (its marker key is a file, and a compiled hook
 * opens no store), so it does not pay to load Security.framework, on every
 * prompt and tool call, only to turn its dialogs off. Every other command
 * that must not show a dialog does.
 */
export function turnsKeychainDialogsOff(argv: readonly string[]): boolean {
  if (allowsKeychainDialogs(argv)) return false
  const global = parseGlobalArgs(argv)
  return !(global.ok && global.value.argv[0] === 'hook')
}

/** Only a compiled program on macOS reads the Keychain through Security.framework; elsewhere there is nothing to turn off. */
async function keychainDialogsFor(argv: readonly string[]): Promise<void> {
  if (currentPlatform().os !== 'macos' || !turnsKeychainDialogsOff(argv)) return
  const { isCompiledProgram } = await import('../../system/runtime/program')
  if (!isCompiledProgram()) return
  const { securityFrameworkApi } = await import('../../resources/secrets/stores/security-framework')
  securityFrameworkApi().setInteraction(false)
}

async function main(): Promise<void> {
  try {
    requireDirect()
    const argv = process.argv.slice(2)
    await keychainDialogsFor(argv)
    process.exit(await runKinfold(argv))
  } catch (error: unknown) {
    process.stderr.write(`kinfold: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(EXIT_FAILED)
  }
}

if (import.meta.main) await main()
