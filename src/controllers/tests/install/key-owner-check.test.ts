import { afterEach, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { templateStore } from '../../../resources/tests/backup/store-templates.test-support'
import type { InstallEnv } from '../../../resources/install-plan/env'
import { DB_KEY_REF } from '../../../resources/secrets/credentials'
import { type OwnerCheckSpawn, type OwnerVerdict, macOwnerCheck, remoteSession } from '../../../resources/secrets/owner-check'
import { newDbKey } from '../../../resources/sqlite/keys'
import { fileState } from '../../../resources/sqlite/open'
import { encodeRecoveryCode } from '../../../resources/sqlite/recovery'
import { DB_FILE } from '../../../resources/store/data-dir'
import { AT_THE_MAC, type KeyCommand, OWNER_CHECK_REASONS, runKeyCommand } from '../../install/encrypt'
import { EXIT_FAILED, EXIT_OK } from '../../install/install'
import { type FakeWorld, createWorld } from './test-support'

const worlds: FakeWorld[] = []
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.cleanup()
})

const GATED: readonly KeyCommand[] = ['show-recovery', 'recover', 'encrypt', 'decrypt', 'rekey']

interface Checked {
  w: FakeWorld
  env: InstallEnv
  /** Each check's reason, with how many `security` calls had run when it was asked. */
  asked: { reason: string; callsBefore: number }[]
}

/** An interactive Mac session over an encrypted store (plaintext for encrypt), whose owner check answers `verdict`. */
function mac(command: KeyCommand, verdict: OwnerVerdict, platform: NodeJS.Platform = 'darwin'): Checked {
  const key = newDbKey()
  const plain = command === 'encrypt'
  const w = createWorld({ keychainRefs: plain ? [] : [DB_KEY_REF], platform })
  worlds.push(w)
  if (!plain) w.keychainValues.set(DB_KEY_REF, key)
  templateStore(plain ? 'plain' : 'encrypted', w.dataDir, plain ? undefined : key)
  const asked: Checked['asked'] = []
  const env: InstallEnv = {
    ...w.env,
    io: { ...w.env.io, interactive: true, ask: async () => 'nothing typed', askSecret: async () => encodeRecoveryCode(key) },
    ownerCheck: async (reason) => (asked.push({ reason, callsBefore: w.securityCalls.length }), verdict),
  }
  return { w, env, asked }
}

for (const command of GATED) {
  test(`${command} asks macOS to confirm the person once, naming the command, before any key is read`, async () => {
    const { env, asked } = mac(command, 'confirmed')
    await runKeyCommand(env, command)
    expect(asked).toHaveLength(1)
    expect(asked[0]?.reason).toBe(OWNER_CHECK_REASONS[command])
    expect(asked[0]?.reason).toContain(`kinfold ${command === 'show-recovery' || command === 'recover' ? `key ${command}` : command}`)
    expect(asked[0]?.callsBefore).toBe(0)
  })

  test(`${command}: a cancelled confirmation prints nothing, changes nothing and exits non-zero`, async () => {
    const { w, env } = mac(command, 'denied')
    const path = join(w.dataDir, DB_FILE)
    const before = readFileSync(path)
    const state = fileState(path)
    expect(await runKeyCommand(env, command)).toBe(EXIT_FAILED)
    expect(w.out).toEqual([])
    expect(w.securityCalls).toEqual([])
    expect(readFileSync(path).equals(before)).toBe(true)
    expect(fileState(path)).toBe(state)
  })

  test(`${command} refuses over ssh before asking or reading anything`, async () => {
    const { w, env, asked } = mac(command, 'confirmed')
    expect(await runKeyCommand({ ...env, envVars: { ...env.envVars, SSH_CONNECTION: '10.0.0.2 50000 10.0.0.1 22' } }, command)).toBe(EXIT_FAILED)
    expect(asked).toEqual([])
    expect(w.securityCalls).toEqual([])
    expect(w.out).toEqual([`kinfold ${command}: ${AT_THE_MAC}`])
  })

  test(`${command} refuses when macOS cannot ask (no GUI session or no way to confirm)`, async () => {
    const { w, env } = mac(command, 'unavailable')
    expect(await runKeyCommand(env, command)).toBe(EXIT_FAILED)
    expect(w.out).toEqual([`kinfold ${command}: run this at the Mac itself; it asks macOS to confirm it is you`])
    expect(w.securityCalls).toEqual([])
  })

  test(`${command} on Linux never asks`, async () => {
    const { env, asked } = mac(command, 'denied', 'linux')
    await runKeyCommand(env, command)
    expect(asked).toEqual([])
  })
}

for (const command of ['show-recovery', 'encrypt', 'decrypt', 'rekey'] as const) {
  test(`${command} from a script refuses before asking or reading a key`, async () => {
    const { w, env, asked } = mac(command, 'confirmed')
    expect(await runKeyCommand({ ...env, io: { ...env.io, interactive: false } }, command)).toBe(EXIT_FAILED)
    expect(asked).toEqual([])
    expect(w.securityCalls.some((call) => call.args.includes('-w'))).toBe(false)
    expect(w.out.at(-1)).toContain('needs a terminal')
  })
}

test('key resume asks nothing: it shows and changes no key by itself', async () => {
  const { env, asked } = mac('show-recovery', 'denied')
  expect(await runKeyCommand(env, 'resume')).toBe(EXIT_OK)
  expect(asked).toEqual([])
})

test('ssh variables mark a remote session', () => {
  expect(remoteSession({})).toBe(false)
  expect(remoteSession({ SSH_TTY: '/dev/ttys003' })).toBe(true)
  expect(remoteSession({ SSH_CLIENT: '10.0.0.2 50000 22' })).toBe(true)
  expect(remoteSession({ SSH_CONNECTION: '' })).toBe(false)
})

/** launchctl and the child, answered from a table; every argv recorded. */
function fakeSpawn(manager: string, child: string): { spawn: OwnerCheckSpawn; calls: string[][] } {
  const calls: string[][] = []
  const spawn: OwnerCheckSpawn = async (argv) => {
    calls.push(argv)
    return { exitCode: 0, stdout: argv[0] === '/bin/launchctl' ? `${manager}\n` : child }
  }
  return { spawn, calls }
}

test('the real check runs this program as __owner-check in the GUI session and reads its one-line verdict', async () => {
  const confirmed = fakeSpawn('Aqua', 'confirmed\n')
  expect(await macOwnerCheck(['/p/kinfold'], confirmed.spawn)('show it')).toBe('confirmed')
  expect(confirmed.calls).toEqual([['/bin/launchctl', 'managername'], ['/p/kinfold', '__owner-check', 'show it']])
  expect(await macOwnerCheck(['/p/kinfold'], fakeSpawn('Aqua', 'denied\n').spawn)('x')).toBe('denied')
  // A crash or anything else it prints counts as no answer.
  expect(await macOwnerCheck(['/p/kinfold'], fakeSpawn('Aqua', 'panic: Segmentation fault').spawn)('x')).toBe('unavailable')
  const background = fakeSpawn('Background', 'confirmed\n')
  expect(await macOwnerCheck(['/p/kinfold'], background.spawn)('x')).toBe('unavailable')
  expect(background.calls).toEqual([['/bin/launchctl', 'managername']])
})
