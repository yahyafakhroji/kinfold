import { afterEach, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { templateStore } from '../../../resources/tests/backup/store-templates.test-support'
import type { InstallEnv } from '../../../resources/install-plan/env'
import { DB_KEY_REF } from '../../../resources/secrets/credentials'
import { type OwnerCheckSpawn, type OwnerVerdict, macOwnerCheck, remoteSession, spawnOwnerCheck } from '../../../resources/secrets/owner-check'
import { newDbKey } from '../../../resources/sqlite/keys'
import { fileState } from '../../../resources/sqlite/open'
import { encodeRecoveryCode } from '../../../resources/sqlite/recovery'
import { DB_FILE } from '../../../resources/store/data-dir'
import { AT_THE_MAC, type KeyCommand, OWNER_CHECK_REASONS, WAITING_FOR_APPROVAL, runKeyCommand } from '../../install/encrypt'
import { EXIT_FAILED, EXIT_OK } from '../../install/install'
import { runFramed } from '../../install/prompt/frame'
import { fakeTerminal } from './prompt/fake-terminal'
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
  /** What went to stderr, and how many of those lines were there when the person answered. */
  aside: string[]
  asideAtAnswer: number[]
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
  const aside: string[] = []
  const asideAtAnswer: number[] = []
  const env: InstallEnv = {
    ...w.env,
    io: { ...w.env.io, interactive: true, aside: (line) => void aside.push(line), ask: async () => 'nothing typed', askSecret: async () => encodeRecoveryCode(key) },
    ownerCheck: async (reason, onDialog) => {
      asked.push({ reason, callsBefore: w.securityCalls.length })
      // As the real check does: no dialog, nothing to wait for.
      if (verdict !== 'unavailable') onDialog?.()
      asideAtAnswer.push(aside.length)
      return verdict
    },
  }
  return { w, env, asked, aside, asideAtAnswer }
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

  test(`${command} says on stderr that it waits for a dialog, before the person answers`, async () => {
    const { w, env, aside, asideAtAnswer } = mac(command, 'confirmed')
    await runKeyCommand(env, command)
    expect(aside).toEqual([WAITING_FOR_APPROVAL])
    expect(asideAtAnswer).toEqual([1])
    expect(w.out.join('\n')).not.toContain(WAITING_FOR_APPROVAL)
  })

  test(`${command} says nothing about a dialog where none appears`, async () => {
    const none = mac(command, 'unavailable')
    await runKeyCommand(none.env, command)
    const ssh = mac(command, 'confirmed')
    await runKeyCommand({ ...ssh.env, envVars: { ...ssh.env.envVars, SSH_CONNECTION: '10.0.0.2 50000 10.0.0.1 22' } }, command)
    const linux = mac(command, 'confirmed', 'linux')
    await runKeyCommand(linux.env, command)
    expect([...none.aside, ...ssh.aside, ...linux.aside]).toEqual([])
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

test('on a terminal the waiting line sits on the rail and still goes to stderr', async () => {
  const { env, aside } = mac('show-recovery', 'denied')
  const term = fakeTerminal([])
  await runFramed({ ...env, terminal: term }, 'key show-recovery', (framed) => runKeyCommand(framed, 'show-recovery'))
  expect(aside.map((line) => Bun.stripANSI(line))).toEqual([`│  ${WAITING_FOR_APPROVAL}`])
  expect(term.output()).not.toContain(WAITING_FOR_APPROVAL)
})

test('ssh variables mark a remote session', () => {
  expect(remoteSession({})).toBe(false)
  expect(remoteSession({ SSH_TTY: '/dev/ttys003' })).toBe(true)
  expect(remoteSession({ SSH_CLIENT: '10.0.0.2 50000 22' })).toBe(true)
  expect(remoteSession({ SSH_CONNECTION: '' })).toBe(false)
})

/** launchctl and the child, answered from a table; every argv recorded. The child's output comes in the given pieces. */
function fakeSpawn(manager: string, ...child: string[]): { spawn: OwnerCheckSpawn; calls: string[][] } {
  const calls: string[][] = []
  const spawn: OwnerCheckSpawn = async (argv, onStdout) => {
    calls.push(argv)
    if (argv[0] === '/bin/launchctl') return { exitCode: 0, stdout: `${manager}\n` }
    for (const piece of child) onStdout?.(piece)
    return { exitCode: 0, stdout: child.join('') }
  }
  return { spawn, calls }
}

test('the real check runs this program as __owner-check in the GUI session and reads its verdict', async () => {
  const confirmed = fakeSpawn('Aqua', 'asking\nconfirmed\n')
  expect(await macOwnerCheck(['/p/kinfold'], confirmed.spawn)('show it')).toBe('confirmed')
  expect(confirmed.calls).toEqual([['/bin/launchctl', 'managername'], ['/p/kinfold', '__owner-check', 'show it']])
  expect(await macOwnerCheck(['/p/kinfold'], fakeSpawn('Aqua', 'asking\n', 'denied\n').spawn)('x')).toBe('denied')
  // A crash or anything else it prints counts as no answer.
  expect(await macOwnerCheck(['/p/kinfold'], fakeSpawn('Aqua', 'panic: Segmentation fault').spawn)('x')).toBe('unavailable')
  expect(await macOwnerCheck(['/p/kinfold'], fakeSpawn('Aqua', 'asking\n').spawn)('x')).toBe('unavailable')
  const background = fakeSpawn('Background', 'confirmed\n')
  expect(await macOwnerCheck(['/p/kinfold'], background.spawn)('x')).toBe('unavailable')
  expect(background.calls).toEqual([['/bin/launchctl', 'managername']])
})

test('the real check tells of the dialog once, as soon as the child opens it, and never without one', async () => {
  const told = async (manager: string, ...child: string[]): Promise<number> => {
    let times = 0
    await macOwnerCheck(['/p/kinfold'], fakeSpawn(manager, ...child).spawn)('x', () => void (times += 1))
    return times
  }
  expect(await told('Aqua', 'ask', 'ing\n', 'confirmed\n')).toBe(1)
  // A Mac with no way to confirm the person answers without asking.
  expect(await told('Aqua', 'unavailable\n')).toBe(0)
  expect(await told('Background', 'asking\nconfirmed\n')).toBe(0)
})

test('the child is read as it prints, not only once it ends', async () => {
  const { w } = mac('show-recovery', 'confirmed')
  const seenFile = join(w.root, 'seen')
  // The child ends only after its first line was read; a read that waits for the end would never finish.
  const child = "const { existsSync } = require('node:fs'); process.stdout.write('asking\\n'); while (!existsSync(process.argv[1])) await Bun.sleep(5); process.stdout.write('denied\\n')"
  const result = await spawnOwnerCheck([process.execPath, '-e', child, seenFile], () => writeFileSync(seenFile, ''))
  expect(result).toEqual({ exitCode: 0, stdout: 'asking\ndenied\n' })
})
