import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { stripVTControlCharacters } from 'node:util'
import { createClackPrompts } from '../../../install/prompt/clack'
import { DAEMON_INFO_FILE } from '../../../../resources/store/data-dir'
import type { CliObserverRunner } from '../../../../resources/observer/runners/cli-core'
import { ObserverError } from '../../../../resources/observer/types'
import { DB_KEY_REF } from '../../../../resources/secrets/credentials'
import { NO_DB_KEYS, newDbKey } from '../../../../resources/sqlite/keys'
import { encodeRecoveryCode } from '../../../../resources/sqlite/recovery'
import { openStore } from '../../../../resources/store/db'
import { type ObserverSettingsInput, upsertObserverSettings } from '../../../../resources/store/observer-settings-store'
import { mergeSamHooks } from '../../../../plugins/agents/families/claude-hooks'
import { ENCRYPT_KEY_EXISTS } from '../../../install/encrypt'
import { installPaths } from '../../../../resources/install-plan/env'
import { entryCommand } from '../../../../resources/install-plan/entry'
import { hostHookInstallActions } from '../../../../plugins/agents/host-wiring'
import { ChoiceError, type ChoiceOptions } from '../../../install/observer-choice'
import { runPlan } from '../../../install/plan'
import { fakeTerminal } from '../prompt/fake-terminal'
import { decodeKeys } from '../../../install/prompt/keys'
import type { Key, TerminalIO } from '../../../../resources/install-plan/ports'
import { PromptCancelled, createPrompts } from '../../../install/prompt/prompts'
import { type FakeWorld, createWorld, profilesWithDocsAgent, snapshotTree, startWorldDaemon } from '../test-support'
import { LOCKED_FOLDER_NOTE, type SetupState, readSetupState } from '../../../install/setup/prefill'
import { installRecordAction } from '../../../../resources/install-plan/setup/record'
import { INSTALL_HOSTS } from '../../../install/detect'
import { withBlock } from '../../../install/path-setup'
import { DOCS_HINT, DRY_RUN_NO_CODE, NOT_INSTALLED_HINT, NO_AGENTS_NOTE, NO_TTY_ENCRYPTION_CHANGE, STALE_DB_KEY, type SetupFlags, UNDETECTABLE_HINT, embeddingUrlDefault, freePortFrom, runWizard } from '../../../install/setup/wizard'
import { posixOnly } from '../../../../../test/platform-guards'
import { LOCAL_SETTINGS } from '../../../../resources/vectors/embedding-settings'
import { LOCAL_ENDPOINT, OPENROUTER_FREE_DEFAULT_MODEL } from '../../../../resources/observer/free-models'

let world: FakeWorld | null = null
afterEach(async () => {
  await world?.cleanup()
  world = null
})

const ENTER = '\r'
test('a port some other program answers /health on is not ours: the picker moves past it', async () => {
  const { w } = setup([])
  const foreign = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({ ok: true, version: '9.9.9', schemaVersion: 1, pid: process.pid }) })
  const taken = foreign.port!
  try {
    w.allowedPorts.add(taken)
    w.env.portFree = async (port) => port !== taken
    expect(await freePortFrom(w.env, taken)).toBe(taken + 1)
  } finally {
    await foreign.stop(true)
  }
})

const DOWN = '\u001b[B'
const UP = '\u001b[A'
const CTRL_C = '\u0003'
const CODE_PATTERN = /(?:[0-9A-Z]{5}-){10}[0-9A-Z]{5}/g
const CLAUDE_ROW: ObserverSettingsInput = { host: 'claude-code', provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true }
const CODEX_ROW: ObserverSettingsInput = { host: 'codex', provider: 'codex-cli', model: 'gpt-x', credentialRef: null, enabled: true }
const NO_CHOICE: ChoiceOptions = { yes: false, dryRun: false, skipCheck: false, replaceCredential: false, credentialStdin: false, flags: [] }

// The embedding question is answered by flag here, so each test's keys reach the step it is about; its own tests clear it.
const flagsOf = (over: Partial<SetupFlags> = {}): SetupFlags => ({ dataDir: null, hosts: null, observers: [], noEncrypt: false, port: null, noUpdateCheck: false, noAutoUpdate: false, autoUpdate: false, yes: false, embeddings: LOCAL_SETTINGS, ...over })

interface Setup {
  w: FakeWorld
  term: ReturnType<typeof fakeTerminal>
}

function setup(keys: readonly string[], options: Parameters<typeof createWorld>[0] = {}, terminal?: TerminalIO): Setup {
  const term = fakeTerminal(keys)
  world = createWorld({ interactive: true, terminal: terminal ?? term, ...options })
  world.env.portFree = async () => true
  return { w: world, term }
}

/** Types `prefix`, then reads the last code off the screen and types its last two groups followed by `after`. */
function readingCodeFrom(prefix: readonly string[], after: string): TerminalIO & { output(): string; rawStates(): boolean[] } {
  const base = fakeTerminal(prefix)
  let rest: Key[] | null = null
  return {
    ...base,
    async *keys() {
      yield* base.keys()
      rest ??= decodeKeys(`${([...base.output().matchAll(CODE_PATTERN)].at(-1)?.[0] ?? '').split('-').slice(-2).join('')}${after}`)
      while (rest.length > 0) yield rest.shift() as Key
    },
  }
}

const ask = (w: FakeWorld) => createPrompts(w.env.terminal as TerminalIO)

/** A re-run of a state with no hosts to ask about, so a test reaches one step in a few keys. */
const rerun = (state: SetupState, over: Partial<SetupState> = {}): SetupState => ({ ...state, installed: true, folderLocked: true, ...over })

async function installedWithTwoHosts(w: FakeWorld): Promise<void> {
  const paths = installPaths(w.env)
  mkdirSync(paths.claudeDir, { recursive: true })
  writeFileSync(paths.claudeSettings, JSON.stringify(mergeSamHooks({}, { entry: entryCommand(w.env.mode, 'hook', w.dataDir) }).settings))
  await runPlan(w.env, hostHookInstallActions(w.env, 'codex'), false)
  mkdirSync(w.dataDir, { recursive: true })
  await runPlan(w.env, [installRecordAction(w.dataDir, { channel: 'curl', updateCheck: false, autoUpdate: true, autoUpdateIntro: false, agentHomes: {}, firstInstalledAt: 1_700_000_000_000 })], false)
  const store = openStore(w.dataDir, { keys: NO_DB_KEYS })
  try {
    upsertObserverSettings(store.db, CLAUDE_ROW, 1)
    upsertObserverSettings(store.db, CODEX_ROW, 1)
  } finally {
    store.db.close()
  }
}

test('Enter on every step keeps a re-run unchanged', async () => {
  const { w, term } = setup(Array(12).fill(ENTER), { claudeVersion: '2.0.0', codexVersion: '1.0.0' })
  await installedWithTwoHosts(w)
  const state = await readSetupState(w.env)
  expect(state.wiredHosts).toEqual(['claude-code', 'codex'])
  const answers = await runWizard(w.env, ask(w), state, flagsOf(), NO_CHOICE)
  expect(answers).toMatchObject({ dataDir: state.dataDir, hosts: state.wiredHosts, encryption: { kind: 'keep' }, port: state.port, updateCheck: state.updateCheck })
  expect(answers.observers.map((choice) => choice.input)).toEqual([{ ...CLAUDE_ROW, schedule: 'default', fallback: null }, { ...CODEX_ROW, schedule: 'default', fallback: null }])
  expect(answers.observers.map((choice) => choice.check)).toEqual(['unchanged', 'unchanged'])
  expect(w.checks).toEqual([])
  expect(term.rawStates().at(-1)).toBe(false)
})

test('first install takes all defaults with --yes', async () => {
  const { w } = setup([], { interactive: false, terminal: null, claudeVersion: '2.0.0', codexVersion: '1.0.0', keychainRefs: ['openrouter'] })
  const state = await readSetupState(w.env)
  const answers = await runWizard(w.env, null, state, flagsOf({ yes: true }), { ...NO_CHOICE, yes: true })
  expect(answers).toMatchObject({ dataDir: w.dataDir, hosts: ['claude-code', 'codex'], encryption: { kind: 'new-encrypted', key: null }, port: 37811, updateCheck: true })
  expect(answers.observers.map((choice) => choice.origin)).toEqual(['default', 'default'])
  // --yes never offers a free preset, so it never asks Ollama what it has.
  expect(w.fetches).not.toContain('GET /api/tags')
})

test('--yes never asks, even with a terminal', async () => {
  const { w, term } = setup([], { claudeVersion: '2.0.0' })
  const state = await readSetupState(w.env)
  const answers = await runWizard(w.env, ask(w), state, flagsOf({ yes: true }), { ...NO_CHOICE, yes: true })
  expect(answers.hosts).toEqual(['claude-code'])
  expect(term.output()).toBe('')
  expect(term.rawStates()).toEqual([])
  expect(w.fetches).not.toContain('GET /api/tags')
})

test('the folder is shown locked on a re-run', async () => {
  const { w, term } = setup([])
  const state = rerun(await readSetupState(w.env))
  await expect(runWizard(w.env, ask(w), state, flagsOf(), NO_CHOICE)).rejects.toBeInstanceOf(PromptCancelled)
  expect(term.output()).toContain(LOCKED_FOLDER_NOTE)
  expect(term.output()).toContain(state.dataDir)
  expect(w.securityCalls).toEqual([])
})

test('--data-dir for another folder on a re-run is refused before any question', async () => {
  const { w, term } = setup([])
  const state = rerun(await readSetupState(w.env))
  const failure = await runWizard(w.env, ask(w), state, flagsOf({ dataDir: `${w.root}/elsewhere` }), NO_CHOICE).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(ChoiceError)
  expect((failure as Error).message).toContain(LOCKED_FOLDER_NOTE)
  expect(term.output()).toBe('')
})

posixOnly('POSIX paths')('a first install asks for the folder and expands ~', async () => {
  const { w } = setup(['~/notes\r', ...Array(3).fill(ENTER)])
  const state = await readSetupState(w.env)
  const answers = await runWizard(w.env, ask(w), state, flagsOf({ hosts: [], noEncrypt: true }), NO_CHOICE)
  expect(answers.dataDir).toBe(`${w.home}/notes`)
})

test('a failed observer check asks again before encryption', async () => {
  let calls = 0
  const failingOnce: CliObserverRunner = {
    run: async () => {
      calls += 1
      if (calls === 1) throw new ObserverError('credential_error', 'x')
      return { text: 'OK', model: 'm' }
    },
    runWithFiles: async () => ({ text: 'nothing', model: 'm' }),
    probe: async () => ({ version: '1', binaryPath: '/x' }),
    listModels: async () => [],
  }
  const keys = [ENTER, ENTER, DOWN, DOWN, DOWN, DOWN, ENTER, 'gpt-x\r', ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER]
  const { w, term } = setup(keys, { claudeVersion: '2.0.0', codexVersion: '1.0.0', cliRunner: () => failingOnce })
  await installedWithTwoHosts(w)
  const state = rerun(await readSetupState(w.env), { wiredHosts: ['claude-code'] })
  let outputAtFailure = ''
  const out = w.env.out
  w.env.out = (line) => {
    if (line.includes('failed: credential_error')) outputAtFailure = term.output()
    out(line)
  }
  const answers = await runWizard(w.env, ask(w), state, flagsOf(), NO_CHOICE)
  expect(w.out.some((line) => line.includes('failed: credential_error'))).toBe(true)
  expect(outputAtFailure).toContain('Model for codex-cli')
  expect(outputAtFailure).not.toContain('Encrypt memory.db?')
  expect(term.output()).toContain('Encrypt memory.db?')
  expect(answers.observers[0]?.origin).toBe('saved')
})

test('a wrong tail asks again, and the new code is shown on the terminal only', async () => {
  const terminal = readingCodeFrom([ENTER, ENTER, ENTER, 'AAAAA-BBBBB\r'], '\r\r\r\r\r')
  const { w } = setup([], { claudeVersion: '2.0.0' }, terminal)
  const state = await readSetupState(w.env)
  const flags = flagsOf({ observers: [{ host: 'claude-code', provider: 'claude-cli', model: 'haiku' }] })
  const answers = await runWizard(w.env, createPrompts(terminal), state, flags, { ...NO_CHOICE, flags: flags.observers })
  expect(answers.encryption.kind).toBe('new-encrypted')
  const key = answers.encryption.kind === 'new-encrypted' ? answers.encryption.key : null
  expect(key).toMatch(/^[0-9a-f]{64}$/)
  const code = encodeRecoveryCode(key as string)
  expect(terminal.output().split(code).length - 1).toBe(2)
  expect(w.out.join('\n')).not.toContain(code)
  expect(w.out.join('\n')).not.toContain(key as string)
})

test('Ctrl-C at the code cancels and leaves the terminal in cooked mode', async () => {
  const { w, term } = setup([ENTER, ENTER, CTRL_C])
  const state = await readSetupState(w.env)
  await expect(runWizard(w.env, ask(w), state, flagsOf({ hosts: [] }), NO_CHOICE)).rejects.toBeInstanceOf(PromptCancelled)
  expect(term.output().match(CODE_PATTERN)?.length).toBe(1)
  expect(term.rawStates().at(-1)).toBe(false)
  expect(w.out.join('\n')).not.toMatch(CODE_PATTERN)
})

test('a db-key already in the Keychain is reused, never a second one', async () => {
  const key = newDbKey()
  const code = encodeRecoveryCode(key)
  const tail = code.split('-').slice(-2).join('')
  const { w, term } = setup([ENTER, ENTER, `${tail}\r`, ENTER, ENTER, ENTER], { keychainRefs: [DB_KEY_REF] })
  w.keychainValues.set(DB_KEY_REF, key)
  const state = await readSetupState(w.env)
  const answers = await runWizard(w.env, ask(w), state, flagsOf({ hosts: [] }), NO_CHOICE)
  expect(answers.encryption).toEqual({ kind: 'new-encrypted', key })
  expect(term.output()).toContain(code)
})

test('a db-key whose code cannot be recomputed ends the step with a message', async () => {
  const { w, term } = setup([ENTER, ENTER], { keychainRefs: [DB_KEY_REF] })
  w.keychainValues.set(DB_KEY_REF, 'not-a-key')
  const state = await readSetupState(w.env)
  const failure = await runWizard(w.env, ask(w), state, flagsOf({ hosts: [] }), NO_CHOICE).catch((error: unknown) => error)
  expect(failure).toEqual(new ChoiceError(STALE_DB_KEY))
  // No store exists for show-recovery to read, so the message names the Keychain item, never its value.
  expect(STALE_DB_KEY).toContain('service kinfold and account db-key')
  expect(STALE_DB_KEY).not.toContain('show-recovery')
  expect(STALE_DB_KEY).not.toContain('not-a-key')
  expect(term.output()).not.toMatch(CODE_PATTERN)
  expect(w.securityCalls.some((call) => call.args[0] === '-i')).toBe(false)
})

test('encryption on an encrypted store shows no code', async () => {
  const { w, term } = setup([ENTER, ENTER, ENTER, ENTER])
  const state = rerun(await readSetupState(w.env), { encryption: 'on' })
  const answers = await runWizard(w.env, ask(w), state, flagsOf({ hosts: [] }), NO_CHOICE)
  expect(answers.encryption).toEqual({ kind: 'keep' })
  expect(term.output()).toContain('kinfold key show-recovery')
  expect(term.output()).not.toMatch(CODE_PATTERN)
})

test('turning encryption off asks for decrypt', async () => {
  const tail = [ENTER, ENTER, ENTER]
  const state = async (w: FakeWorld): Promise<SetupState> => rerun(await readSetupState(w.env), { encryption: 'on' })
  const typed = setup(['n', 'decrypt\r', ...tail])
  const yes = await runWizard(typed.w.env, ask(typed.w), await state(typed.w), flagsOf({ hosts: [] }), NO_CHOICE)
  expect(yes.encryption).toEqual({ kind: 'decrypt-existing' })
  await world?.cleanup()
  const other = setup(['n', 'nope\r', ...tail])
  const kept = await runWizard(other.w.env, ask(other.w), await state(other.w), flagsOf({ hosts: [] }), NO_CHOICE)
  expect(kept.encryption).toEqual({ kind: 'keep' })
})

test('a plaintext store stays plain on Enter and encrypts with a confirmed code on yes', async () => {
  const plain = setup([ENTER, ENTER, ENTER, ENTER])
  const state = rerun(await readSetupState(plain.w.env), { encryption: 'off' })
  expect((await runWizard(plain.w.env, ask(plain.w), state, flagsOf({ hosts: [] }), NO_CHOICE)).encryption).toEqual({ kind: 'keep' })
  await world?.cleanup()
  const terminal = readingCodeFrom(['y'], '\r\r\r\r')
  const on = setup([], {}, terminal)
  const answers = await runWizard(on.w.env, createPrompts(terminal), rerun(await readSetupState(on.w.env), { encryption: 'off' }), flagsOf({ hosts: [] }), NO_CHOICE)
  expect(answers.encryption.kind).toBe('encrypt-existing')
  const key = answers.encryption.kind === 'encrypt-existing' ? (answers.encryption.key ?? '') : ''
  expect(terminal.output()).toContain(encodeRecoveryCode(key))
})

test('turning encryption on beside an existing db-key is refused before any code is shown', async () => {
  const { w, term } = setup(['y', ENTER, ENTER, ENTER], { keychainRefs: [DB_KEY_REF] })
  w.keychainValues.set(DB_KEY_REF, newDbKey())
  const state = rerun(await readSetupState(w.env), { encryption: 'off' })
  await expect(runWizard(w.env, ask(w), state, flagsOf({ hosts: [] }), NO_CHOICE)).rejects.toThrow(ENCRYPT_KEY_EXISTS)
  expect(term.output()).not.toMatch(CODE_PATTERN)
  expect(term.output()).not.toContain('Recovery code')
})

test('a taken port suggests the next free one', async () => {
  const { w, term } = setup([ENTER, ENTER, ENTER, ENTER])
  w.env.portFree = async (port) => port !== 37811
  const state = await readSetupState(w.env)
  const answers = await runWizard(w.env, ask(w), state, flagsOf({ hosts: [], noEncrypt: true }), NO_CHOICE)
  expect(answers.port).toBe(37812)
  expect(term.output()).toContain('Port 37811 is in use')
})

const holderIs = (pid: string) => (argv: readonly string[]) =>
  argv[0] === '/usr/sbin/lsof' ? { exitCode: 0, stdout: `${pid}\n` } : undefined

async function defaultPortWith(daemonPid: number, commandOverride?: (argv: readonly string[]) => { exitCode: number; stdout: string } | undefined): Promise<number> {
  const { w } = setup([], { commandOverride })
  w.env.portFree = async (port) => port !== 37811
  mkdirSync(w.dataDir, { recursive: true })
  writeFileSync(join(w.dataDir, DAEMON_INFO_FILE), JSON.stringify({ pid: daemonPid, port: 37811 }))
  const state = await readSetupState(w.env)
  const answers = await runWizard(w.env, null, state, flagsOf({ hosts: [], noEncrypt: true, yes: true }), { ...NO_CHOICE, yes: true })
  return answers.port
}

test('our own daemon too busy to answer /health keeps its port under --yes', async () => {
  expect(await defaultPortWith(process.pid, holderIs(String(process.pid)))).toBe(37811)
  expect(await defaultPortWith(process.pid)).toBe(37811)
})

test('another process on the port moves the default even when daemon.json names that port', async () => {
  expect(await defaultPortWith(process.pid, holderIs('999999'))).toBe(37812)
})

test('a daemon.json pid that is no longer running does not claim the port', async () => {
  expect(await defaultPortWith(2_147_483_646)).toBe(37812)
})

test('a running daemon recorded on another port does not claim the taken one', async () => {
  const { w } = setup([])
  w.env.portFree = async (port) => port !== 37811
  mkdirSync(w.dataDir, { recursive: true })
  writeFileSync(join(w.dataDir, DAEMON_INFO_FILE), JSON.stringify({ pid: process.pid, port: 37900 }))
  const state = rerun(await readSetupState(w.env), { port: 37811 })
  const answers = await runWizard(w.env, null, state, flagsOf({ hosts: [], noEncrypt: true, yes: true }), { ...NO_CHOICE, yes: true })
  expect(answers.port).toBe(37812)
})

test('our own daemon on the saved port keeps it', async () => {
  const { w } = setup([ENTER, ENTER, ENTER, ENTER], { keychainRefs: [DB_KEY_REF] })
  w.keychainValues.set(DB_KEY_REF, newDbKey())
  mkdirSync(w.dataDir, { recursive: true })
  const daemon = startWorldDaemon(w, w.dataDir)
  try {
    w.env.portFree = async () => false
    const state = rerun(await readSetupState(w.env), { port: daemon.port, encryption: 'off' })
    const answers = await runWizard(w.env, ask(w), state, flagsOf({ hosts: [] }), NO_CHOICE)
    expect(answers.port).toBe(daemon.port)
    expect(await freePortFrom(w.env, daemon.port)).toBe(daemon.port)
  } finally {
    await daemon.stop()
  }
})

test('a typed port outside 1024-65535 is asked again', async () => {
  const { w } = setup([ENTER, '80\r', '40000\r', ENTER, ENTER])
  const state = rerun(await readSetupState(w.env), { encryption: 'off' })
  const answers = await runWizard(w.env, ask(w), state, flagsOf({ hosts: [] }), NO_CHOICE)
  expect(answers.port).toBe(40000)
})

test('without a TTY an existing-store encryption change refuses', async () => {
  const { w } = setup([], { interactive: false, terminal: null })
  const state = rerun(await readSetupState(w.env), { encryption: 'on' })
  const failure = await runWizard(w.env, null, state, flagsOf({ hosts: [], noEncrypt: true }), NO_CHOICE).catch((error: unknown) => error)
  expect(failure).toEqual(new ChoiceError(NO_TTY_ENCRYPTION_CHANGE))
  const kept = await runWizard(w.env, null, state, flagsOf({ hosts: [] }), NO_CHOICE)
  expect(kept.encryption).toEqual({ kind: 'keep' })
})

test('without a TTY a flag wins, then the saved value, and the observer step needs --yes or --observer', async () => {
  const { w } = setup([], { interactive: false, terminal: null, claudeVersion: '2.0.0' })
  const state = rerun(await readSetupState(w.env), { port: 38000, updateCheck: false, encryption: 'off', wiredHosts: ['claude-code'] })
  const failure = await runWizard(w.env, null, state, flagsOf(), NO_CHOICE).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(ChoiceError)
  expect((failure as Error).message).toContain('without a TTY')
  const flags = flagsOf({ observers: [{ host: 'claude-code', provider: 'claude-cli', model: 'haiku' }], noUpdateCheck: true })
  const answers = await runWizard(w.env, null, state, flags, { ...NO_CHOICE, flags: flags.observers })
  expect(answers).toMatchObject({ port: 38000, updateCheck: false, encryption: { kind: 'keep' } })
  expect((await runWizard(w.env, null, state, { ...flags, port: 40000 }, { ...NO_CHOICE, flags: flags.observers })).port).toBe(40000)
})

test('a wired host whose agent is gone can still be kept or unticked', async () => {
  const { w } = setup(Array(6).fill(ENTER))
  const state = rerun(await readSetupState(w.env), { wiredHosts: ['claude-code'], encryption: 'off' })
  const flags = flagsOf({ observers: [{ host: 'claude-code', provider: 'claude-cli', model: 'haiku' }] })
  const answers = await runWizard(w.env, ask(w), state, flags, { ...NO_CHOICE, flags: flags.observers })
  expect(answers.hosts).toEqual(['claude-code'])
})

test('with no agent found the list is still shown, and Enter wires none', async () => {
  const { w, term } = setup([ENTER, ENTER, ENTER, ENTER, ENTER])
  const state = await readSetupState(w.env)
  const answers = await runWizard(w.env, ask(w), state, flagsOf({ noEncrypt: true }), NO_CHOICE)
  expect(answers.hosts).toEqual([])
  expect(term.output()).toContain('Which agents should share memory?')
  expect(term.output()).toContain('Claude Code (not installed)')
})

test('a headless no-agent run says so', async () => {
  const { w } = setup([], { interactive: false, terminal: null })
  const answers = await runWizard(w.env, null, await readSetupState(w.env), flagsOf({ yes: true, noEncrypt: true }), { ...NO_CHOICE, yes: true })
  expect(answers.hosts).toEqual([])
  expect(w.out.some((line) => line.includes('No supported agent was found'))).toBe(true)
})

test('--yes on a re-run keeps exactly the wired set', async () => {
  // claude-code is wired but not detected; codex is detected but not wired.
  const { w } = setup([], { interactive: false, terminal: null, codexVersion: '1.0.0' })
  const state = rerun(await readSetupState(w.env), { wiredHosts: ['claude-code'], encryption: 'off' })
  const flags = flagsOf({ yes: true, observers: [{ host: 'claude-code', provider: 'claude-cli', model: 'haiku' }] })
  const answers = await runWizard(w.env, null, state, flags, { ...NO_CHOICE, yes: true, flags: flags.observers })
  expect(answers.hosts).toEqual(['claude-code'])
  expect(answers.encryption).toEqual({ kind: 'keep' })
})

test('declining the summary cancels', async () => {
  const { w } = setup([ENTER, ENTER, ENTER, 'n'])
  const state = await readSetupState(w.env)
  await expect(runWizard(w.env, ask(w), state, flagsOf({ hosts: [], noEncrypt: true }), NO_CHOICE)).rejects.toBeInstanceOf(PromptCancelled)
})

test('the wizard writes nothing to the machine', async () => {
  const { w } = setup(Array(12).fill(ENTER), { claudeVersion: '2.0.0', codexVersion: '1.0.0' })
  await installedWithTwoHosts(w)
  const state = await readSetupState(w.env)
  const before = snapshotTree(w.root)
  const calls = w.securityCalls.length
  await runWizard(w.env, ask(w), state, flagsOf(), NO_CHOICE)
  expect(snapshotTree(w.root)).toEqual(before)
  expect(w.securityCalls.slice(calls).some((call) => call.args[0] === '-i')).toBe(false)
})

test('a dry run shows no recovery code, and says a real run would show one at this step', async () => {
  const fresh = setup([ENTER, ENTER, ENTER, ENTER, ENTER])
  const state = await readSetupState(fresh.w.env)
  const answers = await runWizard(fresh.w.env, ask(fresh.w), state, flagsOf({ hosts: [] }), { ...NO_CHOICE, dryRun: true })
  expect(answers.encryption).toEqual({ kind: 'new-encrypted', key: null })
  expect(fresh.term.output()).not.toMatch(CODE_PATTERN)
  expect(fresh.term.output()).toContain(DRY_RUN_NO_CODE)
  await world?.cleanup()
  const plain = setup(['y', ENTER, ENTER, ENTER])
  const plainState = rerun(await readSetupState(plain.w.env), { encryption: 'off' })
  const converted = await runWizard(plain.w.env, ask(plain.w), plainState, flagsOf({ hosts: [] }), { ...NO_CHOICE, dryRun: true })
  expect(converted.encryption).toEqual({ kind: 'encrypt-existing', key: null })
  expect(plain.term.output()).not.toMatch(CODE_PATTERN)
  expect(plain.term.output()).toContain(DRY_RUN_NO_CODE)
})

const DOCS_NOTE = DOCS_HINT

test('a detected docs-level agent is listed but starts unticked', async () => {
  const { w, term } = setup(Array(9).fill(ENTER), { claudeVersion: '2.0.0' })
  const state = await readSetupState(w.env)
  const answers = await runWizard(w.env, ask(w), state, flagsOf({ noEncrypt: true }), NO_CHOICE, undefined, profilesWithDocsAgent())
  expect(answers.hosts).toEqual(['claude-code'])
  expect(term.output()).toContain(`Gemini CLI`)
  expect(term.output()).toContain(`gemini answered --version · capture, context, search · ${DOCS_NOTE}`)
})

test('a detected live agent starts ticked', async () => {
  const { w, term } = setup(Array(9).fill(ENTER), { claudeVersion: '2.0.0' })
  const state = await readSetupState(w.env)
  const answers = await runWizard(w.env, ask(w), state, flagsOf({ noEncrypt: true }), NO_CHOICE, undefined, profilesWithDocsAgent(false))
  expect(answers.hosts).toEqual(['claude-code'])
  expect(term.output()).toContain('Claude Code')
  expect(term.output()).toContain('2.0.0 · capture, context, search')
  // The agent step only: the observer step lists an unproven provider with its own reason.
  expect(term.output().split('Observer for ')[0]).not.toContain(DOCS_NOTE)
})

test('--yes installs detected live agents and leaves detected docs agents out unless --hosts names them', async () => {
  const { w } = setup([], { interactive: false, terminal: null, claudeVersion: '2.0.0', keychainRefs: ['openrouter'] })
  const state = await readSetupState(w.env)
  const profiles = profilesWithDocsAgent()
  const choice = { ...NO_CHOICE, yes: true }
  const byDefault = await runWizard(w.env, null, state, flagsOf({ yes: true }), choice, undefined, profiles)
  expect(byDefault.hosts).toEqual(['claude-code'])
  const named = await runWizard(w.env, null, state, flagsOf({ yes: true, hosts: ['claude-code', 'gemini-cli'] }), choice, undefined, profiles)
  expect(named.hosts).toEqual(['claude-code', 'gemini-cli'])
})

const ABSENT_BESIDE_CLAUDE = ['OpenCode', 'Codex', 'Grok Build (Cursor)', 'Gemini CLI', 'Qwen Code', 'Factory Droid', 'Devin', 'Kilo Code', 'Cline', 'GitHub Copilot', 'Antigravity', 'Junie', 'Kiro', 'Amp', 'Kimi Code', 'Auggie', 'Goose', 'Crush', 'Zed', 'Warp', 'Grok CLI']

/** The rows of the agent question as last drawn, without colour. */
function agentRows(output: string): string[] {
  const drawn = output.slice(output.lastIndexOf('Which agents should share memory?', output.lastIndexOf('[ ] ')))
  return drawn.split(/\r?\n/).map((line) => line.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').trim()).filter((line) => /^(> )?\[[ x]\] /.test(line))
}

test('every supported agent is a row: found ones can be ticked, the rest are shown as not installed', async () => {
  const { w, term } = setup(Array(9).fill(ENTER), { claudeVersion: '2.1.311 (Claude Code)' })
  const state = await readSetupState(w.env)
  const answers = await runWizard(w.env, ask(w), state, flagsOf({ noEncrypt: true }), NO_CHOICE)
  expect(answers.hosts).toEqual(['claude-code'])
  const rows = agentRows(term.output())
  expect(rows).toHaveLength(INSTALL_HOSTS.length)
  expect(rows).toHaveLength(23)
  expect(rows[0]).toBe('> [x] Claude Code  2.1.311 · capture, context, search')
  for (const name of ABSENT_BESIDE_CLAUDE) expect(rows).toContain(`[ ] ${name} (${NOT_INSTALLED_HINT})`)
  expect(rows).toContain(`[ ] Continue  ${UNDETECTABLE_HINT}`)
  // No folded line any more: the rows say it.
  expect(term.output()).not.toContain('not found: ')
})

test('Continue cannot be detected, so it starts unticked and can be picked', async () => {
  // Down moves from Claude Code over every disabled row to Continue, the only other open one.
  const { w, term } = setup([ENTER, DOWN, ' ', ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER], { claudeVersion: '2.0.0', keychainRefs: ['openrouter'] })
  const state = await readSetupState(w.env)
  const answers = await runWizard(w.env, ask(w), state, flagsOf({ noEncrypt: true }), NO_CHOICE)
  expect(answers.hosts).toEqual(['claude-code', 'continue'])
  expect(agentRows(term.output())).toContain(`> [x] Continue  ${UNDETECTABLE_HINT}`)
})

test('an agent whose version is not supported is shown, disabled, with the reason', async () => {
  const { w, term } = setup(Array(9).fill(ENTER), { claudeVersion: '2.0.0', opencodeVersion: '1.4.0' })
  const state = await readSetupState(w.env)
  const answers = await runWizard(w.env, ask(w), state, flagsOf({ noEncrypt: true }), NO_CHOICE)
  expect(answers.hosts).toEqual(['claude-code'])
  expect(agentRows(term.output())).toContain('[ ] OpenCode (OpenCode 1.4.0 is not supported: the plugin needs OpenCode 2.0 or later)')
})

test('a disabled row cannot be ticked: Space on the list never adds an agent that is not installed', async () => {
  const { w } = setup([ENTER, ' ', DOWN, DOWN, ' ', ' ', ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER], { keychainRefs: ['openrouter'] })
  const state = await readSetupState(w.env)
  const answers = await runWizard(w.env, ask(w), state, flagsOf({ noEncrypt: true }), NO_CHOICE)
  for (const host of answers.hosts) expect(host).toBe('continue')
})

test('auto-update is off by default while releases are unsigned, and a flag or a saved choice turns it on', async () => {
  const { w } = setup([], { interactive: false, terminal: null, claudeVersion: '2.0.0', codexVersion: '1.0.0', keychainRefs: ['openrouter'] })
  const state = await readSetupState(w.env)
  expect(state).toMatchObject({ updateCheck: true, autoUpdate: false, autoUpdateIntro: false })
  const yes = { ...NO_CHOICE, yes: true }
  expect((await runWizard(w.env, null, state, flagsOf({ yes: true }), yes)).autoUpdate).toBe(false)
  expect((await runWizard(w.env, null, state, flagsOf({ yes: true, updates: 'patch' }), yes)).autoUpdate).toBe(true)
  expect((await runWizard(w.env, null, { ...state, autoUpdate: true }, flagsOf({ yes: true }), yes)).autoUpdate).toBe(true)
  expect((await runWizard(w.env, null, { ...state, autoUpdate: true }, flagsOf({ yes: true, noAutoUpdate: true }), yes)).autoUpdate).toBe(false)
})

test('one Updates question sets the daily check and automatic patch updates; by default it checks and installs nothing by itself', async () => {
  const flags = flagsOf({ hosts: [], noEncrypt: true })
  // The cursor starts on the default, "Check daily and tell me", the third row.
  const kept = setup([ENTER, ENTER, ENTER, ENTER])
  expect(await runWizard(kept.w.env, ask(kept.w), await readSetupState(kept.w.env), flags, NO_CHOICE)).toMatchObject({ updateCheck: true, autoUpdate: false })
  expect(kept.term.output()).toContain('Check daily, install patch releases')
  expect(kept.term.output()).toContain('Updates         checked daily; nothing installs by itself')
  await kept.w.cleanup()

  const patch = setup([ENTER, ENTER, UP, UP, ENTER, ENTER])
  expect(await runWizard(patch.w.env, ask(patch.w), await readSetupState(patch.w.env), flags, NO_CHOICE)).toMatchObject({ updateCheck: true, autoUpdate: true })
  expect(patch.term.output()).toContain('Updates         patch releases install themselves; larger ones wait for your yes')
  await patch.w.cleanup()

  const off = setup([ENTER, ENTER, DOWN, DOWN, ENTER, ENTER])
  expect(await runWizard(off.w.env, ask(off.w), await readSetupState(off.w.env), flags, NO_CHOICE)).toMatchObject({ updateCheck: false, autoUpdate: false })
  expect(off.term.output()).toContain('Updates         off')
})

test('a saved choice is where the Updates question starts, and --no-auto-update takes that option away', async () => {
  const flags = flagsOf({ hosts: [], noEncrypt: true })
  const saved = setup([ENTER, ENTER, ENTER, ENTER])
  const state = rerun(await readSetupState(saved.w.env), { updateCheck: true, autoUpdate: false, encryption: 'off' })
  expect(await runWizard(saved.w.env, ask(saved.w), state, flagsOf({ hosts: [] }), NO_CHOICE)).toMatchObject({ updateCheck: true, autoUpdate: false })
  await saved.w.cleanup()

  const flagged = setup([ENTER, ENTER, ENTER, ENTER])
  expect(await runWizard(flagged.w.env, ask(flagged.w), await readSetupState(flagged.w.env), { ...flags, noAutoUpdate: true }, NO_CHOICE)).toMatchObject({ updateCheck: true, autoUpdate: false })
  expect(flagged.term.output()).not.toContain('install patch releases')
})

test('--auto-update turns a saved off back on, with or without a terminal', async () => {
  const quiet = setup([], { interactive: false, terminal: null, claudeVersion: '2.0.0', codexVersion: '1.0.0', keychainRefs: ['openrouter'] })
  const off = { ...(await readSetupState(quiet.w.env)), autoUpdate: false }
  expect((await runWizard(quiet.w.env, null, off, flagsOf({ yes: true, autoUpdate: true }), { ...NO_CHOICE, yes: true })).autoUpdate).toBe(true)
  await quiet.w.cleanup()
  const typed = setup([ENTER, ENTER, ENTER, ENTER])
  const state = { ...(await readSetupState(typed.w.env)), autoUpdate: false }
  expect(await runWizard(typed.w.env, ask(typed.w), state, flagsOf({ hosts: [], noEncrypt: true, autoUpdate: true }), NO_CHOICE)).toMatchObject({ updateCheck: true, autoUpdate: true })
})

// ---- the kinfold command ------------------------------------------------------

/** A world installed as a program in ~/.kinfold with zsh as the shell, where the PATH step applies. */
function programSetup(keys: readonly string[], pathEnv = '/usr/bin:/bin'): Setup {
  const made = setup(keys, { claudeVersion: '2.0.0', platform: 'linux' })
  made.w.env = { ...made.w.env, mode: { kind: 'program', binPath: join(made.w.dataDir, 'bin', 'kinfold') }, pathEnv, envVars: { SHELL: '/bin/zsh' } }
  return made
}

posixOnly('POSIX paths')('the PATH question comes after the updates, defaults to yes, and its answer is in the summary', async () => {
  // folder, agents, summaries, observer, fallback, port, updates, impact test, PATH, summary
  const { w, term } = programSetup(Array(10).fill(ENTER))
  const answers = await runWizard(w.env, ask(w), await readSetupState(w.env), flagsOf({ noEncrypt: true }), NO_CHOICE)
  expect(answers.path).toBe('add')
  const output = term.output()
  expect(output.indexOf('Add kinfold to your PATH?')).toBeGreaterThan(output.indexOf('Updates:'))
  expect(output.indexOf('Add kinfold to your PATH?')).toBeLessThan(output.indexOf('Install with these choices?'))
  expect(output).toContain('kinfold command ~/.local/bin/kinfold, with ~/.local/bin on PATH through ~/.zshrc')
})

posixOnly('POSIX paths')('answering no is recorded as a decline, and the summary says PATH is left alone', async () => {
  const { w, term } = programSetup([ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, 'n', ENTER])
  const answers = await runWizard(w.env, ask(w), await readSetupState(w.env), flagsOf({ noEncrypt: true }), NO_CHOICE)
  expect(answers.path).toBe('decline')
  expect(term.output()).toContain('kinfold command ~/.local/bin/kinfold; PATH left alone')
})

posixOnly('POSIX paths')('the PATH question is not asked when ~/.local/bin is on PATH, a flag answered it, or the run is a checkout', async () => {
  const onPath = programSetup(Array(9).fill(ENTER), '/usr/bin')
  onPath.w.env = { ...onPath.w.env, pathEnv: `/usr/bin:${join(onPath.w.home, '.local', 'bin')}` }
  expect((await runWizard(onPath.w.env, ask(onPath.w), await readSetupState(onPath.w.env), flagsOf({ noEncrypt: true }), NO_CHOICE)).path).toBeNull()
  expect(onPath.term.output()).not.toContain('Add kinfold to your PATH?')
  await world?.cleanup()
  const flagged = programSetup(Array(9).fill(ENTER))
  expect((await runWizard(flagged.w.env, ask(flagged.w), await readSetupState(flagged.w.env), flagsOf({ noEncrypt: true, path: 'no-path' }), NO_CHOICE)).path).toBeNull()
  expect(flagged.term.output()).not.toContain('Add kinfold to your PATH?')
  expect(flagged.term.output()).toContain('kinfold command not set up (--no-path)')
  await world?.cleanup()
  const checkout = setup(Array(9).fill(ENTER), { claudeVersion: '2.0.0' })
  expect((await runWizard(checkout.w.env, ask(checkout.w), await readSetupState(checkout.w.env), flagsOf({ noEncrypt: true }), NO_CHOICE)).path).toBeNull()
  expect(checkout.term.output()).not.toContain('kinfold command')
})

test('--yes and a run with no terminal never reach the PATH question', async () => {
  const { w, term } = programSetup([])
  const answers = await runWizard(w.env, ask(w), await readSetupState(w.env), flagsOf({ noEncrypt: true, yes: true }), { ...NO_CHOICE, yes: true })
  expect(answers.path).toBeNull()
  expect(term.output()).toBe('')
})

posixOnly('POSIX paths')('a block already in the startup file does not stop the question on an install that was never asked', async () => {
  const { w, term } = programSetup(Array(10).fill(ENTER))
  writeFileSync(join(w.home, '.zshrc'), withBlock('x\n', 'posix'))
  await runWizard(w.env, ask(w), await readSetupState(w.env), flagsOf({ noEncrypt: true }), NO_CHOICE)
  expect(term.output()).toContain('Add kinfold to your PATH?')
})

// ---- the summary mode -----------------------------------------------------------

test('the wizard asks Summaries for <agent> first, and Off skips the observer question, any key and any check', async () => {
  // Folder, agents, then down twice to Off, then the steps after the observer.
  const { w, term } = setup([ENTER, ENTER, DOWN, DOWN, ENTER, ENTER, ENTER, ENTER, ENTER], { claudeVersion: '2.0.0' })
  const state = await readSetupState(w.env)
  const answers = await runWizard(w.env, ask(w), state, flagsOf({ noEncrypt: true }), NO_CHOICE)
  const plain = stripVTControlCharacters(term.output())
  expect(plain).toContain('Summaries for Claude Code:')
  expect(plain).toContain('memories after every turn · about one model call a minute while you work')
  expect(plain).toContain('one summary when the session ends · fewest calls; memories arrive after you stop')
  expect(plain).toContain('capture only, no summaries · no model calls, nothing new to recall')
  expect(plain).not.toContain('Observer for ')
  expect(answers.observers.map((choice) => choice.input)).toEqual([{ ...CLAUDE_ROW, enabled: false, fallback: null }])
  expect(answers.observers[0]).toMatchObject({ origin: 'prompt', check: 'not run (observer off)', credential: null })
  // No model was called to test a choice that runs none.
  expect(w.commands.filter((command) => command.argv[0] === 'claude' && command.argv[1] !== '--version')).toEqual([])
})

test('the wizard mode question starts on the saved mode, and Save rides on the provider kept', async () => {
  const { w, term } = setup(Array(9).fill(ENTER), { claudeVersion: '2.0.0', codexVersion: '1.0.0' })
  await installedWithTwoHosts(w)
  const store = openStore(w.dataDir, { keys: NO_DB_KEYS })
  try {
    upsertObserverSettings(store.db, { ...CLAUDE_ROW, schedule: 'save' }, 2)
  } finally {
    store.db.close()
  }
  const state = rerun(await readSetupState(w.env), { wiredHosts: ['claude-code'] })
  const answers = await runWizard(w.env, ask(w), state, flagsOf(), NO_CHOICE)
  const plain = stripVTControlCharacters(term.output())
  const question = plain.slice(plain.indexOf('Summaries for Claude Code:'))
  expect(question).toMatch(/> Save/)
  expect(plain).toContain('claude-cli/haiku, save mode  saved')
  expect(plain).not.toContain(OFF_ROW)
  expect(answers.observers[0]).toMatchObject({ input: { ...CLAUDE_ROW, schedule: 'save' }, origin: 'saved', check: 'unchanged' })
})

test('--observer-mode answers the mode question and the wizard still asks for the provider', async () => {
  const { w, term } = setup(Array(9).fill(ENTER), { claudeVersion: '2.0.0', codexVersion: '1.0.0' })
  await installedWithTwoHosts(w)
  const state = rerun(await readSetupState(w.env), { wiredHosts: ['claude-code'] })
  const answers = await runWizard(w.env, ask(w), state, flagsOf(), { ...NO_CHOICE, modes: [{ host: 'claude-code', mode: 'save' }] })
  const plain = stripVTControlCharacters(term.output())
  expect(plain).not.toContain('Summaries for ')
  expect(plain).toContain('Observer for claude-code:')
  expect(answers.observers[0]?.input).toEqual({ ...CLAUDE_ROW, schedule: 'save', fallback: null })
})

/** A re-run of claude-code whose saved row is Off, with the given keys and choice options; returns the wizard's answers. */
async function savedOffRun(keys: readonly string[], choice: ChoiceOptions): Promise<{ w: FakeWorld; answers: Awaited<ReturnType<typeof runWizard>>; plain: string }> {
  const { w, term } = setup(keys, { claudeVersion: '2.0.0', codexVersion: '1.0.0' })
  await installedWithTwoHosts(w)
  const store = openStore(w.dataDir, { keys: NO_DB_KEYS })
  try {
    upsertObserverSettings(store.db, { ...CLAUDE_ROW, enabled: false }, 2)
  } finally {
    store.db.close()
  }
  const state = rerun(await readSetupState(w.env), { wiredHosts: ['claude-code'] })
  const answers = await runWizard(w.env, ask(w), state, flagsOf(), choice)
  return { w, answers, plain: stripVTControlCharacters(term.output()) }
}

test('a saved Off agent switched on at the mode question is a new choice, and its observer is checked', async () => {
  // Agents; the mode question starts on Off, so up twice to Default; then keep the current row and Enter through the rest.
  const { w, answers, plain } = await savedOffRun([ENTER, UP, UP, ENTER, ...Array(7).fill(ENTER)], NO_CHOICE)
  expect(plain).toContain('claude-cli/haiku  saved')
  expect(answers.observers[0]).toMatchObject({ input: { ...CLAUDE_ROW, schedule: 'default' }, origin: 'flag', check: 'ok' })
  expect(w.checks.map((settings) => `${settings.provider}/${settings.model}`)).toEqual(['claude-cli/haiku'])
})

test('--observer-mode default on a saved Off agent in the wizard is a new choice, and its observer is checked', async () => {
  const { w, answers } = await savedOffRun(Array(9).fill(ENTER), { ...NO_CHOICE, modes: [{ host: 'claude-code', mode: 'default' }] })
  expect(answers.observers[0]).toMatchObject({ input: { ...CLAUDE_ROW, schedule: 'default' }, origin: 'flag', check: 'ok' })
  expect(w.checks.map((settings) => `${settings.provider}/${settings.model}`)).toEqual(['claude-cli/haiku'])
})

const OFF_ROW = 'off (capture only, no summaries)'

// ---- the observer question follows what is installed -------------------------

/** The rows of the last observer question drawn, without colour. */
function observerRows(output: string): string[] {
  const plain = output.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
  const drawn = plain.slice(plain.lastIndexOf('Observer for '))
  return drawn.split(/\r?\n/).slice(1).map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('Model for'))
}

const versionProbes = (w: FakeWorld, binary: string): number => w.commands.filter((command) => command.argv[0] === binary && command.argv[1] === '--version').length

test('the observer question offers a CLI provider only when its CLI is on this machine', async () => {
  // Stops at the observer question: the keys run out there.
  const { w, term } = setup([ENTER, ENTER, ENTER], { claudeVersion: '2.0.0', opencodeVersion: '2.1.0' })
  const state = await readSetupState(w.env)
  await expect(runWizard(w.env, ask(w), state, flagsOf({ noEncrypt: true }), NO_CHOICE)).rejects.toBeInstanceOf(PromptCancelled)
  expect(observerRows(term.output()).slice(0, 9)).toEqual([
    '> claude-cli/haiku  built-in default',
    'Free',
    'Local model (Ollama) (Ollama not found; install it from ollama.com and run kinfold install again)',
    'OpenRouter free model  free, needs the OpenRouter key · text goes to OpenRouter, free models may log it',
    'Your plans and keys',
    'claude-cli',
    'openrouter',
    'codex-cli (codex not installed)',
    'opencode-cli',
  ])
  // The agent step asked each CLI for its version; the observer step asked none again.
  for (const binary of ['claude', 'codex', 'opencode']) expect(versionProbes(w, binary)).toBe(1)
})

test('a disabled observer row is skipped by the arrows, and another agent\'s installed CLI can be picked', async () => {
  // claude-code's observer: down lands on OpenRouter free model (Local is closed: no Ollama here), then claude-cli, openrouter; down again skips codex-cli to opencode-cli.
  const keys = [ENTER, ENTER, DOWN, DOWN, DOWN, DOWN, ENTER, 'some/model\r', ENTER, ENTER, ENTER, ENTER, ENTER, ENTER]
  const { w } = setup(keys, { claudeVersion: '2.0.0', opencodeVersion: '2.1.0' })
  const state = await readSetupState(w.env)
  const answers = await runWizard(w.env, ask(w), state, flagsOf({ hosts: ['claude-code'], noEncrypt: true }), NO_CHOICE)
  expect(answers.observers[0]?.input).toMatchObject({ host: 'claude-code', provider: 'opencode-cli', model: 'some/model' })
})

test('a first row that names a missing CLI says so, and the cursor starts on the first row that can be picked', async () => {
  // Claude Code is found by its folder alone: no claude on PATH for the built-in default to run.
  const { w, term } = setup([ENTER, ENTER, ENTER, ENTER, 'some/model\r', ENTER, ENTER, ENTER, ENTER, ENTER], { keychainRefs: ['openrouter'] })
  mkdirSync(installPaths(w.env).claudeDir, { recursive: true })
  const state = await readSetupState(w.env)
  const answers = await runWizard(w.env, ask(w), state, flagsOf({ noEncrypt: true }), { ...NO_CHOICE, skipCheck: true })
  expect(answers.hosts).toEqual(['claude-code'])
  expect(answers.observers[0]?.input).toMatchObject({ provider: 'openrouter', model: 'some/model' })
  const plain = term.output().replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
  expect(plain).toContain('claude-cli/haiku  built-in default · claude not installed; pick another')
  expect(plain).toContain('claude-cli (claude not installed)')
  expect(plain).toContain('> openrouter')
})

test('an agent left out by --hosts still lends its CLI, looked for once and only when a question is asked', async () => {
  const { w, term } = setup([ENTER, ENTER], { claudeVersion: '2.0.0', codexVersion: '0.9.0' })
  const state = await readSetupState(w.env)
  await expect(runWizard(w.env, ask(w), state, flagsOf({ hosts: ['claude-code'], noEncrypt: true }), NO_CHOICE)).rejects.toBeInstanceOf(PromptCancelled)
  expect(observerRows(term.output()).slice(0, 9)).toEqual([
    '> claude-cli/haiku  built-in default',
    'Free',
    'Local model (Ollama) (Ollama not found; install it from ollama.com and run kinfold install again)',
    'OpenRouter free model  free, needs the OpenRouter key · text goes to OpenRouter, free models may log it',
    'Your plans and keys',
    'claude-cli',
    'openrouter',
    'codex-cli',
    'opencode-cli (opencode not installed)',
  ])
  expect(versionProbes(w, 'codex')).toBe(1)
  expect(versionProbes(w, 'claude')).toBe(1)
})

test('--yes and --observer ask nothing, so they look for no CLI beyond the agent step', async () => {
  const { w } = setup([], { interactive: false, terminal: null, claudeVersion: '2.0.0', codexVersion: '0.9.0' })
  const state = await readSetupState(w.env)
  const flags = flagsOf({ yes: true, hosts: ['claude-code'], noEncrypt: true, observers: [{ host: 'claude-code', provider: 'codex-cli', model: 'gpt-x' }] })
  const answers = await runWizard(w.env, null, state, flags, { ...NO_CHOICE, yes: true, flags: flags.observers })
  expect(answers.observers[0]?.input.provider).toBe('codex-cli')
  expect(versionProbes(w, 'codex')).toBe(0)
  // A flag naming a CLI that is not there still fails at today's check, by its class.
  w.env.cliRunnerFor = () => ({ run: async () => { throw new ObserverError('cli_missing', 'x') }, runWithFiles: async () => ({ text: '', model: 'm' }), probe: async () => ({ version: '1', binaryPath: '/x' }), listModels: async () => [] })
  await expect(runWizard(w.env, null, state, flags, { ...NO_CHOICE, yes: true, flags: flags.observers })).rejects.toThrow('observer check for claude-code failed: cli_missing')
})

test('--plain on a terminal gets the same rules as plain lines', async () => {
  const { w } = setup([], { terminal: null, claudeVersion: '2.0.0', answers: ['', 'codex-cli:gpt-x', ''] })
  const asked: string[] = []
  const plainAsk = w.env.io.ask
  w.env.io.ask = async (question) => (asked.push(question), plainAsk(question))
  const state = await readSetupState(w.env)
  const answers = await runWizard(w.env, null, state, flagsOf({ hosts: ['claude-code'], noEncrypt: true }), { ...NO_CHOICE, skipCheck: true })
  expect(asked[1]).toContain('codex-cli (codex not installed), opencode-cli (opencode not installed), goose-cli (goose not installed),')
  expect(w.out).toContain('codex-cli cannot be picked: codex not installed')
  expect(answers.observers[0]?.origin).toBe('default')
})

test('a saved choice whose CLI is gone stays on its row with the warning, and can still be kept', async () => {
  // Wired and saved while claude was installed; now only the folder is left. Up from openrouter skips the disabled claude-cli row and the heading to OpenRouter free model, and up again past the closed Local row and the Free heading to the saved one.
  const { w, term } = setup([ENTER, ENTER, UP, UP, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER], { codexVersion: '1.0.0' })
  await installedWithTwoHosts(w)
  const state = rerun(await readSetupState(w.env), { wiredHosts: ['claude-code'] })
  const answers = await runWizard(w.env, ask(w), state, flagsOf(), NO_CHOICE)
  const plain = term.output().replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
  expect(plain).toContain('claude-cli/haiku  saved · claude not installed; pick another')
  expect(plain).toContain('> openrouter')
  expect(answers.observers[0]).toMatchObject({ input: { ...CLAUDE_ROW, schedule: 'default' }, origin: 'saved', check: 'unchanged' })
})

// ---- the impact test ----------------------------------------------------------

const IMPACT_QUESTION = 'Run the impact test?'

/** A re-run with only the named hosts picked, so the keys reach the impact question quickly: summaries, observer, fallback, port, updates, then it. */
async function impactRun(keys: readonly string[], hosts: SetupFlags['hosts'], over: Partial<SetupFlags> = {}, prepare?: (w: FakeWorld) => void): Promise<{ answers: Awaited<ReturnType<typeof runWizard>>; output: string }> {
  const { w, term } = setup(keys, { claudeVersion: '2.0.0', codexVersion: '1.0.0', keychainRefs: ['openrouter'] })
  mkdirSync(w.dataDir, { recursive: true })
  prepare?.(w)
  const state = rerun(await readSetupState(w.env))
  const answers = await runWizard(w.env, ask(w), state, flagsOf({ hosts, noEncrypt: true, ...over }), NO_CHOICE)
  return { answers, output: term.output() }
}

test('the impact test is asked after Updates when Claude Code is picked, and defaults to no', async () => {
  // summaries, observer, fallback, port, updates, impact test, summary
  const { answers, output } = await impactRun(Array(7).fill(ENTER), ['claude-code'])
  expect(answers.holdout).toBe(false)
  expect(output).toContain('Run the impact test? Kinfold skips memory on about 1 in 10 Claude Code prompts and compares token use, to measure what memory saves.')
  expect(output.indexOf(IMPACT_QUESTION)).toBeGreaterThan(output.indexOf('Updates:'))
  expect(output.indexOf(IMPACT_QUESTION)).toBeLessThan(output.indexOf('Install with these choices?'))
  expect(output).toContain('Impact test     off')
})

test('answering yes turns the impact test on, and the summary says so', async () => {
  const { answers, output } = await impactRun([ENTER, ENTER, ENTER, ENTER, ENTER, 'y', ENTER], ['claude-code'])
  expect(answers.holdout).toBe(true)
  expect(output).toContain('Impact test     on for Claude Code')
})

test('the impact test is not asked when Claude Code is not among the picked agents', async () => {
  // summaries, observer, fallback, port, updates, summary
  const { answers, output } = await impactRun(Array(6).fill(ENTER), ['codex'])
  expect(answers.holdout).toBeUndefined()
  expect(output).not.toContain(IMPACT_QUESTION)
  expect(output).not.toContain('Impact test')
})

test('a saved impact test choice is the default on a later install', async () => {
  const { answers } = await impactRun(Array(7).fill(ENTER), ['claude-code'], {}, (w) => writeFileSync(join(w.dataDir, 'display.json'), JSON.stringify({ showRecall: true, holdout: true })))
  expect(answers.holdout).toBe(true)
})

test('--holdout and --no-holdout answer the impact question, so it is not asked', async () => {
  for (const holdout of [true, false]) {
    const { answers, output } = await impactRun(Array(6).fill(ENTER), ['claude-code'], { holdout })
    expect(answers.holdout).toBeUndefined()
    expect(output).not.toContain(IMPACT_QUESTION)
    await world?.cleanup()
    world = null
  }
})

test('--yes and a run with no terminal keep the saved impact test choice by asking nothing', async () => {
  const { w, term } = setup([], { claudeVersion: '2.0.0' })
  const answers = await runWizard(w.env, ask(w), await readSetupState(w.env), flagsOf({ yes: true }), { ...NO_CHOICE, yes: true })
  expect(answers.holdout).toBeUndefined()
  expect(term.output()).toBe('')
  const quiet = await runWizard(w.env, null, await readSetupState(w.env), flagsOf(), NO_CHOICE).catch(() => null)
  expect(quiet?.holdout).toBeUndefined()
})

// ---- API providers, endpoints, goose and auggie -------------------------------

test('the observer question lists the API providers with what each needs, and auggie-cli as not pickable', async () => {
  const { w, term } = setup([ENTER, ENTER, ENTER], { claudeVersion: '2.0.0', opencodeVersion: '2.1.0' })
  const state = await readSetupState(w.env)
  await expect(runWizard(w.env, ask(w), state, flagsOf({ noEncrypt: true }), NO_CHOICE)).rejects.toBeInstanceOf(PromptCancelled)
  const rows = observerRows(term.output())
  expect(rows.slice(9, 16)).toEqual([
    'goose-cli (goose not installed)',
    'anthropic-api  your Anthropic API key',
    'openai-api  your OpenAI API key',
    'gemini-api  your Google AI Studio key',
    'qwen-api  your DashScope key and its region\'s address',
    'openai-compatible  any OpenAI-style server: Ollama, LM Studio, Groq, DeepSeek…',
    expect.stringMatching(/^auggie-cli \(built from the docs, not proven/) as unknown as string,
  ])
})

test('picking an API provider offers its cheap default model and saves its key ref', async () => {
  // claude installed only: pickable rows are current, OpenRouter free model, claude-cli, openrouter, then the API providers.
  const keys = [ENTER, ENTER, ...Array(4).fill(DOWN), ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER]
  const { w } = setup(keys, { claudeVersion: '2.0.0', keychainRefs: ['anthropic'] })
  const state = await readSetupState(w.env)
  const answers = await runWizard(w.env, ask(w), state, flagsOf({ hosts: ['claude-code'], noEncrypt: true }), { ...NO_CHOICE, skipCheck: true })
  expect(answers.observers[0]?.input).toEqual({ host: 'claude-code', provider: 'anthropic-api', model: 'claude-haiku-5-5', credentialRef: 'anthropic', enabled: true, schedule: 'default', fallback: null })
})

test('picking the OpenAI-compatible provider asks for the model, then the address, and a local one needs no key', async () => {
  const keys = [ENTER, ENTER, ...Array(8).fill(DOWN), ENTER, 'llama3.2\r', ENTER, ENTER, ENTER, ENTER, ENTER, ENTER]
  const { w, term } = setup(keys, { claudeVersion: '2.0.0' })
  const state = await readSetupState(w.env)
  const answers = await runWizard(w.env, ask(w), state, flagsOf({ hosts: ['claude-code'], noEncrypt: true }), { ...NO_CHOICE, skipCheck: true })
  expect(answers.observers[0]?.input).toEqual({ host: 'claude-code', provider: 'openai-compatible', model: 'llama3.2', credentialRef: null, enabled: true, schedule: 'default', endpoint: 'http://127.0.0.1:11434/v1', fallback: null })
  expect(term.output()).toContain('Endpoint for openai-compatible on claude-code (https, or http on this machine; Enter for http://127.0.0.1:11434/v1)')
})

test('an agent whose own CLI cannot observe is told why at its observer question', async () => {
  const { w, term } = setup([ENTER, ENTER], { claudeVersion: '2.0.0' })
  const state = await readSetupState(w.env)
  await expect(runWizard(w.env, ask(w), state, flagsOf({ hosts: ['gemini-cli'], noEncrypt: true }), NO_CHOICE)).rejects.toBeInstanceOf(PromptCancelled)
  expect(term.output().replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')).toContain('Gemini CLI cannot summarise through its own CLI')
})

const EMBEDDINGS_QUESTION = 'Embeddings for semantic search:'

test('the embedding question comes after Updates, starts on the local model, and Enter changes nothing', async () => {
  // summaries, observer, fallback, port, updates, embeddings, summary
  const { answers, output } = await impactRun(Array(7).fill(ENTER), ['codex'], { embeddings: undefined })
  expect(output.indexOf(EMBEDDINGS_QUESTION)).toBeGreaterThan(output.indexOf('Updates:'))
  expect(output).toContain('runs on this machine, free, nothing leaves it')
  expect(output).toContain('Embeddings      local model (on this machine)')
  expect(answers.embeddings).toBeUndefined()
})

test('picking OpenRouter is sent', async () => {
  const { answers, output } = await impactRun([ENTER, ENTER, ENTER, ENTER, ENTER, DOWN, ENTER, ENTER], ['codex'], { embeddings: undefined })
  expect(answers.embeddings).toEqual({ provider: 'openrouter', llmUrl: null, llmModel: null, llmDims: null })
  expect(output).toContain('Embeddings      OpenRouter')
})

test('a local LLM asks for its address and model, with Ollama defaults', async () => {
  const { answers, output } = await impactRun([ENTER, ENTER, ENTER, ENTER, ENTER, DOWN, DOWN, ENTER, ENTER, ENTER, ENTER], ['codex'], { embeddings: undefined })
  expect(answers.embeddings).toEqual({ provider: 'local-llm', llmUrl: 'http://127.0.0.1:11434/v1', llmModel: 'nomic-embed-text', llmDims: null })
  expect(output).toContain('Local LLM address:')
  expect(output).toContain('Embeddings      local LLM nomic-embed-text at http://127.0.0.1:11434/v1')
})

test('--embeddings answers the question, so it is not asked, and is sent', async () => {
  const flag = { provider: 'openrouter' as const, llmUrl: null, llmModel: null, llmDims: null }
  const { answers, output } = await impactRun(Array(6).fill(ENTER), ['codex'], { embeddings: flag })
  expect(output).not.toContain(EMBEDDINGS_QUESTION)
  expect(answers.embeddings).toEqual(flag)
})

test('--yes asks nothing about embeddings and sends nothing', async () => {
  const { w } = setup([], { claudeVersion: '2.0.0' })
  const answers = await runWizard(w.env, ask(w), await readSetupState(w.env), flagsOf({ yes: true, embeddings: undefined }), { ...NO_CHOICE, yes: true })
  expect(answers.embeddings).toBeUndefined()
})

test('a local LLM embedding address defaults to the saved one, then to an OpenAI-compatible observer on this machine', () => {
  const observer = (endpoint: string) => ({ input: { host: 'codex', provider: 'openai-compatible' as const, model: 'm', credentialRef: null, enabled: true, endpoint }, origin: 'prompt' as const, check: 'skipped' }) as unknown as Parameters<typeof embeddingUrlDefault>[1][number]
  expect(embeddingUrlDefault(null, [observer('http://127.0.0.1:1234/v1')])).toBe('http://127.0.0.1:1234/v1')
  expect(embeddingUrlDefault('http://127.0.0.1:5/v1', [observer('http://127.0.0.1:1234/v1')])).toBe('http://127.0.0.1:5/v1')
  // A remote observer endpoint is never offered: embeddings stay on this machine.
  expect(embeddingUrlDefault(null, [observer('https://api.groq.com/openai/v1')])).toBe('http://127.0.0.1:11434/v1')
})

test('the Updates question offers patch, notify and off, each level with or without betas, which are off by default', async () => {
  const flags = flagsOf({ hosts: [], noEncrypt: true })
  const kept = setup([ENTER, ENTER, ENTER, ENTER])
  expect(await runWizard(kept.w.env, ask(kept.w), await readSetupState(kept.w.env), flags, NO_CHOICE)).toMatchObject({ updateCheck: true, autoUpdate: false, beta: false })
  const output = kept.term.output()
  expect(output).toContain('Check daily, install patch releases, and download larger ones for your yes')
  expect(output).toContain('Updates         checked daily; nothing installs by itself')
  expect(output).toContain('Beta releases   no')
  await kept.w.cleanup()

  // One row down from the default: the same level with betas.
  const beta = setup([ENTER, ENTER, DOWN, ENTER, ENTER])
  expect(await runWizard(beta.w.env, ask(beta.w), await readSetupState(beta.w.env), flags, NO_CHOICE)).toMatchObject({ updateCheck: true, autoUpdate: false, beta: true })
  expect(beta.term.output()).toContain('Beta releases   offered, each waiting for your yes')
  await beta.w.cleanup()

  // One row up: patch releases install themselves, betas included.
  const patchBeta = setup([ENTER, ENTER, UP, ENTER, ENTER])
  expect(await runWizard(patchBeta.w.env, ask(patchBeta.w), await readSetupState(patchBeta.w.env), flags, NO_CHOICE)).toMatchObject({ updateCheck: true, autoUpdate: true, beta: true })
})

test('turning updates off keeps the saved beta choice, and the summary leaves betas out', async () => {
  const flags = flagsOf({ hosts: [], noEncrypt: true })
  // The saved choice, notify with betas, is where the cursor starts: off is one row down.
  const off = setup([ENTER, ENTER, DOWN, ENTER, ENTER])
  const state = { ...(await readSetupState(off.w.env)), beta: true }
  expect(await runWizard(off.w.env, ask(off.w), state, flags, NO_CHOICE)).toMatchObject({ updateCheck: false, beta: true })
  expect(off.term.output()).not.toContain('Beta releases')
})

test('--updates and --beta answer the question, with or without a terminal', async () => {
  const quiet = setup([], { interactive: false, terminal: null, claudeVersion: '2.0.0', codexVersion: '1.0.0', keychainRefs: ['openrouter'] })
  const state = await readSetupState(quiet.w.env)
  const yes = { ...NO_CHOICE, yes: true }
  expect(await runWizard(quiet.w.env, null, state, flagsOf({ yes: true, updates: 'notify', beta: true }), yes)).toMatchObject({ updateCheck: true, autoUpdate: false, beta: true })
  expect(await runWizard(quiet.w.env, null, { ...state, beta: true }, flagsOf({ yes: true, beta: false }), yes)).toMatchObject({ beta: false })
  expect(await runWizard(quiet.w.env, null, { ...state, beta: true }, flagsOf({ yes: true }), yes)).toMatchObject({ beta: true })
  await quiet.w.cleanup()
  const typed = setup([ENTER, ENTER, ENTER])
  expect(await runWizard(typed.w.env, ask(typed.w), await readSetupState(typed.w.env), flagsOf({ hosts: [], noEncrypt: true, updates: 'off', beta: true }), NO_CHOICE)).toMatchObject({ updateCheck: false, beta: true })
  expect(typed.term.output()).not.toContain('Updates:')
  await typed.w.cleanup()
  const betaOnly = setup([ENTER, ENTER, ENTER, ENTER])
  expect(await runWizard(betaOnly.w.env, ask(betaOnly.w), await readSetupState(betaOnly.w.env), flagsOf({ hosts: [], noEncrypt: true, beta: true }), NO_CHOICE)).toMatchObject({ updateCheck: true, autoUpdate: false, beta: true })
  expect(betaOnly.term.output()).toContain('Check daily and tell me, betas included')
})

for (const [name, enter] of [['\\r', '\r'], ['\\r\\n', '\r\n']] as const) test(`on the clack screen an encrypted store keeps its encryption on Enter sent as ${name}, and the screen says Yes`, async () => {
  const { w } = setup([])
  const input = new PassThrough()
  const output = new PassThrough()
  let screen = ''
  output.on('data', (chunk: Buffer) => (screen += chunk.toString()))
  // Enter at every question, as a person accepting each default would.
  const typing = setInterval(() => input.write(enter), 15)
  try {
    const state = rerun(await readSetupState(w.env), { encryption: 'on' })
    const answers = await runWizard(w.env, createClackPrompts({ input, output }), state, flagsOf({ hosts: [] }), NO_CHOICE)
    expect(answers.encryption).toEqual({ kind: 'keep' })
    const shown = stripVTControlCharacters(screen)
    const asked = shown.lastIndexOf('Keep memory.db encrypted?')
    expect(asked).toBeGreaterThan(-1)
    expect(shown.slice(asked).split('\n').slice(1, 3).join('\n')).toContain('Yes')
  } finally {
    clearInterval(typing)
  }
})

test('a typed port that is in use is refused with who holds it, and the question is asked again', async () => {
  // Folder, then the port typed twice (a busy one, then a free one), then the rest by default.
  const { w, term } = setup([ENTER, `40123${ENTER}`, `40124${ENTER}`, ENTER, ENTER, ENTER])
  w.env.portFree = async (port) => port !== 40123
  w.env.run = async (request) => (request.argv[0] === '/usr/sbin/lsof' ? { exitCode: 0, stdout: '4242\n', stderr: '' } : { exitCode: 1, stdout: '', stderr: '' })
  const answers = await runWizard(w.env, ask(w), await readSetupState(w.env), flagsOf({ hosts: [], noEncrypt: true }), NO_CHOICE)
  expect(answers.port).toBe(40124)
  expect(term.output()).toContain('Port 40123 is in use (process 4242). Port for the daemon:')
  // The suggested port was free, so the first question names no busy port.
  expect(term.output()).not.toContain('Port 37811 is in use')
})

// ---- the Free group: Local model (Ollama) and OpenRouter free model -------------

const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models'
const LOCAL_HINT = 'free, on this machine, nothing leaves it'
const FREE_HINT = 'free, needs the OpenRouter key · text goes to OpenRouter, free models may log it'
const OLLAMA_NOT_FOUND = 'Ollama not found; install it from ollama.com and run kinfold install again'
const OLLAMA_NO_CHAT = 'Ollama has no chat models; run ollama pull qwen2.5:7b and run kinfold install again'

type Answer = 'down' | 'html' | unknown

/** Answers Ollama's /api/tags and OpenRouter's model list as given; every other call goes to the world's own fetch. Returns the URLs each was asked at. */
function freeLists(w: FakeWorld, lists: { ollama?: Answer; openrouter?: Answer }): { ollama: string[]; openrouter: string[] } {
  const asked = { ollama: [] as string[], openrouter: [] as string[] }
  const base = w.env.fetch
  const reply = (answer: Answer): Response => {
    if (answer === 'down') throw new TypeError('connection refused')
    if (answer === 'html') return new Response('<html>hello</html>', { status: 200, headers: { 'content-type': 'text/html' } })
    return Response.json(answer)
  }
  w.env.fetch = async (url, init) => {
    if (url.endsWith(':11434/api/tags') && lists.ollama !== undefined) {
      asked.ollama.push(url)
      return reply(lists.ollama)
    }
    if (url === OPENROUTER_MODELS_URL && lists.openrouter !== undefined) {
      asked.openrouter.push(url)
      return reply(lists.openrouter)
    }
    if (url === OPENROUTER_MODELS_URL) asked.openrouter.push(url)
    return base(url, init)
  }
  return asked
}

const ollamaModels = (...models: [string, number?][]) => ({ models: models.map(([name, size]) => ({ name, size: size ?? 1_000_000_000, details: { family: 'llama' } })) })
const freeIds = (...ids: string[]) => ({ data: ids.map((id) => ({ id })) })

/** A first install of claude-code alone that stops at the observer question: the keys run out there. */
async function observerQuestion(lists: { ollama?: Answer; openrouter?: Answer }): Promise<string[]> {
  const { w, term } = setup([ENTER, ENTER], { claudeVersion: '2.0.0' })
  freeLists(w, lists)
  const state = await readSetupState(w.env)
  await expect(runWizard(w.env, ask(w), state, flagsOf({ hosts: ['claude-code'], noEncrypt: true }), NO_CHOICE)).rejects.toBeInstanceOf(PromptCancelled)
  return observerRows(term.output())
}

test('the observer question lists the Free group first, under its heading, then Your plans and keys', async () => {
  const rows = await observerQuestion({ ollama: ollamaModels(['qwen2.5:3b'], ['llama3.2:3b'], ['mistral:7b']) })
  expect(rows.slice(0, 8)).toEqual([
    '> claude-cli/haiku  built-in default',
    'Free',
    `Local model (Ollama)  ${LOCAL_HINT} · 3 models installed`,
    `OpenRouter free model  ${FREE_HINT}`,
    'Your plans and keys',
    'claude-cli',
    'openrouter',
    'codex-cli (codex not installed)',
  ])
  // Unproven rows stay last.
  expect(rows.at(-1)).toMatch(/^auggie-cli \(/)
})

test('one chat model reads 1 model installed', async () => {
  const rows = await observerQuestion({ ollama: ollamaModels(['qwen2.5:3b'], ['nomic-embed-text']) })
  expect(rows[2]).toBe(`Local model (Ollama)  ${LOCAL_HINT} · 1 model installed`)
})

test('Ollama not answering, or answering with something that is not Ollama, disables the Local row as not found', async () => {
  for (const ollama of ['down', 'html', { what: 'else' }] as const) {
    const rows = await observerQuestion({ ollama })
    expect(rows[2]).toBe(`Local model (Ollama) (${OLLAMA_NOT_FOUND})`)
    await world?.cleanup()
    world = null
  }
})

test('Ollama with only an embedding model disables the Local row: it has no chat models', async () => {
  const rows = await observerQuestion({ ollama: ollamaModels(['nomic-embed-text:latest']) })
  expect(rows[2]).toBe(`Local model (Ollama) (${OLLAMA_NO_CHAT})`)
})

test('Ollama is asked once per wizard run however many agents there are, and OpenRouter not at all until it is picked', async () => {
  const { w } = setup(Array(12).fill(ENTER), { claudeVersion: '2.0.0', codexVersion: '1.0.0' })
  await installedWithTwoHosts(w)
  const asked = freeLists(w, { ollama: ollamaModels(['qwen2.5:3b']) })
  const answers = await runWizard(w.env, ask(w), await readSetupState(w.env), flagsOf(), NO_CHOICE)
  expect(answers.observers.map((choice) => choice.check)).toEqual(['unchanged', 'unchanged'])
  expect(asked.ollama).toEqual(['http://127.0.0.1:11434/api/tags'])
  expect(asked.openrouter).toEqual([])
})

test('picking Local asks which of Ollama\'s models, starting on the suggested one, and saves Ollama\'s address with no key and no address question', async () => {
  // folder, summaries, Down to Local, the model question takes its suggestion, then port, updates, impact test, summary.
  const { w, term } = setup([ENTER, ENTER, DOWN, ENTER, ENTER, ...Array(5).fill(ENTER)], { claudeVersion: '2.0.0' })
  freeLists(w, { ollama: ollamaModels(['llama3.2:3b', 2_000_000_000], ['qwen2.5:3b', 1_900_000_000], ['mistral:7b', 4_100_000_000]) })
  const state = await readSetupState(w.env)
  const answers = await runWizard(w.env, ask(w), state, flagsOf({ hosts: ['claude-code'], noEncrypt: true }), { ...NO_CHOICE, skipCheck: true })
  expect(answers.observers[0]?.input).toEqual({ host: 'claude-code', provider: 'openai-compatible', model: 'qwen2.5:3b', credentialRef: null, enabled: true, schedule: 'default', endpoint: LOCAL_ENDPOINT, fallback: null })
  const plain = stripVTControlCharacters(term.output())
  expect(plain).toContain('Local model for Claude Code:')
  expect(plain).toContain('llama3.2:3b  2.0 GB')
  expect(plain).toContain('mistral:7b  4.1 GB')
  expect(plain).not.toContain('Endpoint for')
  expect(plain).not.toContain('Model for openai-compatible')
})

test('Local ends with another model…, which asks for a name held to the model rules', async () => {
  // folder, summaries, Down to Local, Down twice from the suggested qwen2.5:3b to another model…, a too long name is refused, a good one taken, then the rest.
  const keys = [ENTER, ENTER, DOWN, ENTER, DOWN, DOWN, ENTER, `${'x'.repeat(201)}\r`, 'my-model:1b\r', ...Array(5).fill(ENTER)]
  const { w, term } = setup(keys, { claudeVersion: '2.0.0' })
  freeLists(w, { ollama: ollamaModels(['llama3.2:3b'], ['qwen2.5:3b'], ['mistral:7b']) })
  const state = await readSetupState(w.env)
  const answers = await runWizard(w.env, ask(w), state, flagsOf({ hosts: ['claude-code'], noEncrypt: true }), { ...NO_CHOICE, skipCheck: true })
  expect(answers.observers[0]?.input).toMatchObject({ provider: 'openai-compatible', model: 'my-model:1b', endpoint: LOCAL_ENDPOINT, credentialRef: null })
  const plain = stripVTControlCharacters(term.output())
  expect(plain).toContain('another model…')
  expect(plain).toContain('at most 200 characters')
})

test('another model… on the OpenRouter free list refuses a name over 200 characters', async () => {
  const keys = [ENTER, ENTER, DOWN, ENTER, DOWN, ENTER, `${'x'.repeat(201)}:free\r`, 'vendor/typed:free\r', ...Array(5).fill(ENTER)]
  const { w, term } = setup(keys, { claudeVersion: '2.0.0', keychainRefs: ['openrouter'] })
  freeLists(w, { ollama: 'down', openrouter: freeIds('meta/llama-x:free', OPENROUTER_FREE_DEFAULT_MODEL) })
  const state = await readSetupState(w.env)
  const answers = await runWizard(w.env, ask(w), state, flagsOf({ hosts: ['claude-code'], noEncrypt: true }), { ...NO_CHOICE, skipCheck: true })
  expect(answers.observers[0]?.input).toMatchObject({ model: 'vendor/typed:free' })
  expect(term.output()).toContain('at most 200 characters')
})

/** A re-run of claude-code whose saved row is a Local model. */
async function savedLocalRun(keys: readonly string[], model: string, ollama: Answer) {
  const { w, term } = setup(keys, { claudeVersion: '2.0.0', codexVersion: '1.0.0' })
  await installedWithTwoHosts(w)
  const store = openStore(w.dataDir, { keys: NO_DB_KEYS })
  try {
    upsertObserverSettings(store.db, { host: 'claude-code', provider: 'openai-compatible', model, credentialRef: null, enabled: true, endpoint: LOCAL_ENDPOINT }, 2)
  } finally {
    store.db.close()
  }
  freeLists(w, { ollama })
  const state = rerun(await readSetupState(w.env), { wiredHosts: ['claude-code'] })
  const answers = await runWizard(w.env, ask(w), state, flagsOf({ noEncrypt: true }), { ...NO_CHOICE, skipCheck: true })
  return { answers, plain: stripVTControlCharacters(term.output()) }
}

test('a saved Local row reads Local model (Ollama) · <model>, saved, and Enter keeps it even when Ollama no longer lists it', async () => {
  const { answers, plain } = await savedLocalRun(Array(8).fill(ENTER), 'qwen2.5:3b', ollamaModels(['llama3.2:3b']))
  expect(plain).toContain('> Local model (Ollama) · qwen2.5:3b  saved')
  expect(answers.observers[0]).toMatchObject({ input: { provider: 'openai-compatible', model: 'qwen2.5:3b', endpoint: LOCAL_ENDPOINT }, origin: 'saved', check: 'unchanged' })
})

test('picking Local again on a saved model Ollama no longer has starts on the suggested one', async () => {
  // agents, summaries, Down to Local, the model question, then the rest.
  const { answers } = await savedLocalRun([ENTER, ENTER, DOWN, ENTER, ENTER, ...Array(5).fill(ENTER)], 'gone:7b', ollamaModels(['mistral:7b'], ['llama3.2:3b']))
  expect(answers.observers[0]?.input).toMatchObject({ provider: 'openai-compatible', model: 'llama3.2:3b', endpoint: LOCAL_ENDPOINT })
})

test('picking OpenRouter free reads the free list only then, offers its ids and another model, and asks for the OpenRouter key', async () => {
  // folder, summaries, Down to OpenRouter free (Local is disabled: no Ollama here), the model question takes its suggestion, then the rest.
  const { w, term } = setup([ENTER, ENTER, DOWN, ENTER, ENTER, ...Array(5).fill(ENTER)], { claudeVersion: '2.0.0', secrets: ['sk-or-test'] })
  const asked = freeLists(w, { ollama: 'down', openrouter: freeIds('meta/llama-x:free', OPENROUTER_FREE_DEFAULT_MODEL, 'openai/gpt-x') })
  const state = await readSetupState(w.env)
  const answers = await runWizard(w.env, ask(w), state, flagsOf({ hosts: ['claude-code'], noEncrypt: true }), { ...NO_CHOICE, skipCheck: true })
  expect(answers.observers[0]?.input).toEqual({ host: 'claude-code', provider: 'openrouter', model: OPENROUTER_FREE_DEFAULT_MODEL, credentialRef: 'openrouter', enabled: true, schedule: 'default', fallback: null })
  expect(answers.observers[0]?.credential).toEqual({ ref: 'openrouter', value: 'sk-or-test' })
  expect(asked.openrouter).toEqual([OPENROUTER_MODELS_URL])
  const plain = stripVTControlCharacters(term.output())
  const question = plain.slice(plain.indexOf('OpenRouter free model for Claude Code:'))
  expect(question).toContain('meta/llama-x:free')
  expect(question).toContain('another model…')
  expect(question).not.toContain('openai/gpt-x')
})

test('the OpenRouter free list shows at most 20 ids', async () => {
  const ids = Array.from({ length: 25 }, (_, i) => `vendor/m${i}:free`)
  const { w, term } = setup([ENTER, ENTER, DOWN, ENTER], { claudeVersion: '2.0.0' })
  freeLists(w, { ollama: 'down', openrouter: freeIds(...ids) })
  const state = await readSetupState(w.env)
  await expect(runWizard(w.env, ask(w), state, flagsOf({ hosts: ['claude-code'], noEncrypt: true }), NO_CHOICE)).rejects.toBeInstanceOf(PromptCancelled)
  const plain = stripVTControlCharacters(term.output())
  expect(plain).toContain('vendor/m19:free')
  expect(plain).not.toContain('vendor/m20:free')
})

test('another model asks for an id, held to the :free rule', async () => {
  // Down from the suggested id to another model…, then a paid id is refused and a free one taken.
  const keys = [ENTER, ENTER, DOWN, ENTER, DOWN, ENTER, 'vendor/paid\r', 'vendor/typed:free\r', ...Array(5).fill(ENTER)]
  const { w, term } = setup(keys, { claudeVersion: '2.0.0', keychainRefs: ['openrouter'] })
  freeLists(w, { ollama: 'down', openrouter: freeIds('meta/llama-x:free', OPENROUTER_FREE_DEFAULT_MODEL) })
  const state = await readSetupState(w.env)
  const answers = await runWizard(w.env, ask(w), state, flagsOf({ hosts: ['claude-code'], noEncrypt: true }), { ...NO_CHOICE, skipCheck: true })
  expect(answers.observers[0]?.input).toMatchObject({ provider: 'openrouter', model: 'vendor/typed:free', credentialRef: 'openrouter' })
  expect(term.output()).toContain('a free OpenRouter model id ends in :free')
})

test('an unreadable free list asks for the id as text, starting on the suggested default', async () => {
  const { w, term } = setup([ENTER, ENTER, DOWN, ENTER, ENTER, ...Array(5).fill(ENTER)], { claudeVersion: '2.0.0', keychainRefs: ['openrouter'] })
  freeLists(w, { ollama: 'down', openrouter: 'down' })
  const state = await readSetupState(w.env)
  const answers = await runWizard(w.env, ask(w), state, flagsOf({ hosts: ['claude-code'], noEncrypt: true }), { ...NO_CHOICE, skipCheck: true })
  expect(answers.observers[0]?.input).toMatchObject({ provider: 'openrouter', model: OPENROUTER_FREE_DEFAULT_MODEL })
  expect(stripVTControlCharacters(term.output())).toContain(`OpenRouter free model for Claude Code: (${OPENROUTER_FREE_DEFAULT_MODEL})`)
})
