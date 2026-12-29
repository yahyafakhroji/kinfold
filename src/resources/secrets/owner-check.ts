// Asks macOS to confirm the person at the Mac (Touch ID, or the login password
// where Touch ID is not set up) before a command shows or changes the
// database key. LocalAuthentication is Objective-C, reached through the
// Objective-C runtime over bun:ffi.
//
// Its reply arrives on another thread through a thread-safe JSCallback, and
// Bun crashes tearing such a callback down at exit. So the check runs in a
// child of this same program (`kinfold __owner-check <reason>`), which prints
// a line when it opens the dialog and its verdict after, and leaves with
// _exit, skipping the teardown; the command that asked keeps running unharmed.

import { writeSync } from 'node:fs'
import { CFunction, FFIType, JSCallback, type Pointer, dlopen, ptr } from 'bun:ffi'
import { type NativePointer, isNull } from './native-pointer'

export type OwnerVerdict = 'confirmed' | 'denied' | 'unavailable'

/** `onDialog` is called once macOS is asked to open its dialog, and not at all when none can open. */
export type OwnerCheck = (reason: string, onDialog?: () => void) => Promise<OwnerVerdict>

const VERDICTS: readonly OwnerVerdict[] = ['confirmed', 'denied', 'unavailable']

/** Set by ssh for a remote login: macOS would show the dialog to whoever sits at the Mac, not to the person typing. */
export function remoteSession(env: Readonly<Record<string, string | undefined>>): boolean {
  return [env.SSH_CONNECTION, env.SSH_TTY, env.SSH_CLIENT].some((value) => value !== undefined && value !== '')
}

export const OWNER_CHECK_COMMAND = '__owner-check'

/** The child's line for "the dialog opens now", ahead of its verdict. */
const ASKING = 'asking'

/** LAPolicyDeviceOwnerAuthentication: biometrics, else the login password. */
const POLICY_OWNER_AUTHENTICATION = 2
const BLOCK_IS_GLOBAL = 1 << 28
const BLOCK_SIZE = 32
const RTLD_DEFAULT = -2
const RTLD_NOW = 2
const LIBOBJC = '/usr/lib/libobjc.A.dylib'
const LIBSYSTEM = '/usr/lib/libSystem.B.dylib'
const LOCAL_AUTHENTICATION = '/System/Library/Frameworks/LocalAuthentication.framework/LocalAuthentication'

function cstring(text: string): Buffer {
  return Buffer.from(`${text}\0`, 'utf8')
}

/**
 * The LocalAuthentication call itself, for the child. Resolves once macOS
 * replies; `cancelAfterMs` invalidates the request first (tests of the reply
 * path without anyone answering).
 */
export function evaluateOwner(reason: string, options: { cancelAfterMs?: number; onDialog?: () => void } = {}): Promise<OwnerVerdict> {
  const sys = dlopen(LIBSYSTEM, {
    dlsym: { args: [FFIType.i64, FFIType.ptr], returns: FFIType.ptr },
    dlopen: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.ptr },
  }).symbols
  // Loading the framework registers LAContext with the runtime.
  if (sys.dlopen(cstring(LOCAL_AUTHENTICATION), RTLD_NOW) === null) throw new Error('LocalAuthentication cannot be loaded')
  const objc = dlopen(LIBOBJC, {
    objc_getClass: { args: [FFIType.ptr], returns: FFIType.ptr },
    sel_registerName: { args: [FFIType.ptr], returns: FFIType.ptr },
  }).symbols
  const address = (name: string): NativePointer => {
    const found = sys.dlsym(RTLD_DEFAULT, cstring(name))
    if (isNull(found)) throw new Error(`no ${name}`)
    return found
  }
  const msgSend = address('objc_msgSend')
  const send = {
    object: CFunction({ ptr: msgSend, args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr }),
    string: CFunction({ ptr: msgSend, args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.ptr }),
    canEvaluate: CFunction({ ptr: msgSend, args: [FFIType.ptr, FFIType.ptr, FFIType.i64, FFIType.ptr], returns: FFIType.bool }),
    evaluate: CFunction({ ptr: msgSend, args: [FFIType.ptr, FFIType.ptr, FFIType.i64, FFIType.ptr, FFIType.ptr], returns: FFIType.void }),
    void: CFunction({ ptr: msgSend, args: [FFIType.ptr, FFIType.ptr], returns: FFIType.void }),
  }
  const cls = (name: string): NativePointer => {
    const found = objc.objc_getClass(cstring(name))
    if (isNull(found)) throw new Error(`no class ${name}`)
    return found
  }
  const sel = (name: string): Pointer => objc.sel_registerName(cstring(name)) as Pointer

  const context = send.object(send.object(cls('LAContext'), sel('alloc')), sel('init')) as Pointer
  if (!send.canEvaluate(context, sel('canEvaluatePolicy:error:'), POLICY_OWNER_AUTHENTICATION, null)) return Promise.resolve('unavailable')
  const text = send.string(cls('NSString'), sel('stringWithUTF8String:'), cstring(reason)) as Pointer

  return new Promise<OwnerVerdict>((resolve) => {
    // The NSError the reply carries may be gone by the time this runs, so only the BOOL is read.
    const reply = new JSCallback((_block: Pointer, success: boolean) => resolve(success ? 'confirmed' : 'denied'), {
      args: [FFIType.ptr, FFIType.bool, FFIType.ptr],
      returns: FFIType.void,
      threadsafe: true,
    })
    // A global block: { isa, flags, reserved, invoke, descriptor }, descriptor { reserved, size }.
    const descriptor = new BigUint64Array([0n, BigInt(BLOCK_SIZE)])
    const block = Buffer.alloc(BLOCK_SIZE)
    block.writeBigUInt64LE(BigInt(address('_NSConcreteGlobalBlock') as unknown as number), 0)
    block.writeInt32LE(BLOCK_IS_GLOBAL, 8)
    block.writeBigUInt64LE(BigInt(reply.ptr as unknown as number), 16)
    block.writeBigUInt64LE(BigInt(ptr(descriptor) as unknown as number), 24)
    // Held until the process ends, which is _exit right after the verdict.
    keepAlive.push(reply, descriptor, block)
    options.onDialog?.()
    send.evaluate(context, sel('evaluatePolicy:localizedReason:reply:'), POLICY_OWNER_AUTHENTICATION, text, ptr(block))
    if (options.cancelAfterMs !== undefined) setTimeout(() => send.void(context, sel('invalidate')), options.cancelAfterMs)
  })
}

const keepAlive: unknown[] = []

/** Leaves without Bun's teardown, which would crash on the pending thread-safe callback. */
function hardExit(code: number): never {
  const libc = dlopen(LIBSYSTEM, { _exit: { args: [FFIType.i32], returns: FFIType.void } }).symbols
  libc._exit(code)
  throw new Error('unreachable')
}

/** `kinfold __owner-check <reason>`: prints ASKING if a dialog opens, then one verdict line, and exits 0. */
export async function runOwnerCheckChild(reason: string, options: { cancelAfterMs?: number } = {}): Promise<never> {
  let verdict: OwnerVerdict
  try {
    verdict = await evaluateOwner(reason, { ...options, onDialog: () => void writeSync(1, `${ASKING}\n`) })
  } catch {
    verdict = 'unavailable'
  }
  writeSync(1, `${verdict}\n`)
  return hardExit(0)
}

export interface OwnerCheckSpawn {
  /** `onStdout` gets each piece of the output as it comes. */
  (argv: string[], onStdout?: (text: string) => void): Promise<{ exitCode: number | null; stdout: string }>
}

export const spawnOwnerCheck: OwnerCheckSpawn = async (argv, onStdout) => {
  const child = Bun.spawn(argv, { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' })
  const decoder = new TextDecoder()
  let stdout = ''
  for await (const chunk of child.stdout) {
    const text = decoder.decode(chunk, { stream: true })
    stdout += text
    onStdout?.(text)
  }
  return { exitCode: await child.exited, stdout }
}

/** The GUI login session's launchd manager is Aqua; a background or ssh session has none to show a dialog in. */
async function hasGuiSession(spawn: OwnerCheckSpawn): Promise<boolean> {
  const result = await spawn(['/bin/launchctl', 'managername'])
  return result.exitCode === 0 && result.stdout.trim() === 'Aqua'
}

/** The real check: this same program run as `__owner-check` (with the script for a checkout run). */
export function macOwnerCheck(program: readonly string[], spawn: OwnerCheckSpawn = spawnOwnerCheck): OwnerCheck {
  return async (reason, onDialog) => {
    if (!(await hasGuiSession(spawn))) return 'unavailable'
    let printed = ''
    let told = false
    const result = await spawn([...program, OWNER_CHECK_COMMAND, reason], (text) => {
      printed += text
      if (told || !printed.startsWith(`${ASKING}\n`)) return
      told = true
      onDialog?.()
    })
    const verdict = result.stdout.trim().split('\n').at(-1) ?? ''
    return (VERDICTS as readonly string[]).includes(verdict) ? (verdict as OwnerVerdict) : 'unavailable'
  }
}
