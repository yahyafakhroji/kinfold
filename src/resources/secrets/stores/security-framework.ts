// The macOS login keychain through Security.framework over bun:ffi, so the
// items Kinfold writes trust only the program that wrote them. The legacy
// SecKeychain* and SecAccess* calls are the ones that keep a per-program
// access list on the login keychain; SecItem's access groups need
// entitlements an ad-hoc signed program cannot carry.
//
// No value ever reaches an error, a log line or argv: failures carry the
// OSStatus only, and every buffer that held a value is zeroed after use.

import { FFIType, type Pointer, dlopen, ptr, read, toArrayBuffer } from 'bun:ffi'

export type KeychainFind = { status: 'ok'; value: string } | { status: 'missing' | 'needs-approval' | 'error'; code: number }

export type KeychainCreate = { ok: true } | { ok: false; code: number }

export type KeychainRemove = 'removed' | 'missing' | { code: number }

/** The keychain calls the macOS store makes; the real one is securityFrameworkApi, tests use a fake. */
export interface KeychainApi {
  /** False for the `security` tool's way, whose items trust `security`: nothing is locked to Kinfold. */
  readonly locks: boolean
  find(service: string, account: string): KeychainFind
  /** Item metadata only; the value is not read and no dialog shows. */
  exists(service: string, account: string): boolean | { code: number }
  /** Creates an item whose access list trusts only the running program. Never replaces an existing item. */
  createLocked(service: string, account: string, value: string): KeychainCreate
  remove(service: string, account: string): KeychainRemove
  /**
   * Reads the item's access list, never its value. True when its decrypt
   * entry trusts exactly one program and that is this one (by code
   * requirement, so the same program at another path counts); false when it
   * trusts any other set; null when there is no item or the list cannot be read.
   */
  trustsOnlySelf(service: string, account: string): boolean | null
  /** True when `security` (or any program) may read the item without a dialog: an item written the old way. Null when unknown. */
  trustsSecurityTool(service: string, account: string): boolean | null
  /** Off: a read that needs a dialog fails at once instead of showing one. Per process. */
  setInteraction(allowed: boolean): void
}

export const ERR_ITEM_NOT_FOUND = -25300
export const ERR_DUPLICATE_ITEM = -25299
export const ERR_AUTH_FAILED = -25293
export const ERR_INTERACTION_NOT_ALLOWED = -25308
export const ERR_USER_CANCELED = -128

/** The codes a read returns when macOS wants the user to allow it: with interaction off, cancelled, or denied. */
export const APPROVAL_CODES: readonly number[] = [ERR_AUTH_FAILED, ERR_USER_CANCELED, ERR_INTERACTION_NOT_ALLOWED]

export function findStatusOf(code: number): 'missing' | 'needs-approval' | 'error' {
  if (code === ERR_ITEM_NOT_FOUND) return 'missing'
  if (APPROVAL_CODES.includes(code)) return 'needs-approval'
  return 'error'
}

const SECURITY = '/System/Library/Frameworks/Security.framework/Security'
const CORE_FOUNDATION = '/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation'
const LIBSYSTEM = '/usr/lib/libSystem.B.dylib'

// FourCharCodes from SecKeychainItem.h.
const GENERIC_PASSWORD_CLASS = 0x67656e70 // 'genp'
const SERVICE_ATTR = 0x73766365 // 'svce'
const ACCOUNT_ATTR = 0x61636374 // 'acct'
const LABEL_ATTR = 0x6c61626c // 'labl'
const CF_STRING_ENCODING_UTF8 = 0x08000100
const RTLD_DEFAULT = -2
// SecKeychainAttribute is { UInt32 tag; UInt32 length; void *data }: 16 bytes.
// SecKeychainAttributeList is { UInt32 count; (pad); SecKeychainAttribute *attr }: 16 bytes.
const ATTRIBUTE_SIZE = 16

const SECURITY_SYMBOLS = {
  SecTrustedApplicationCreateFromPath: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  SecTrustedApplicationCopyData: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  SecTrustedApplicationCopyRequirement: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  SecRequirementCopyString: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
  SecAccessCreate: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  SecAccessCopyMatchingACLList: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
  SecACLCopyContents: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  SecKeychainItemCreateFromContent: {
    args: [FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
  SecKeychainFindGenericPassword: {
    args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
  SecKeychainItemFreeContent: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  SecKeychainItemDelete: { args: [FFIType.ptr], returns: FFIType.i32 },
  SecKeychainItemCopyAccess: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  SecKeychainSetUserInteractionAllowed: { args: [FFIType.u8], returns: FFIType.i32 },
} as const

const CF_SYMBOLS = {
  CFRelease: { args: [FFIType.ptr], returns: FFIType.void },
  CFArrayCreate: { args: [FFIType.ptr, FFIType.ptr, FFIType.i64, FFIType.ptr], returns: FFIType.ptr },
  CFArrayGetCount: { args: [FFIType.ptr], returns: FFIType.i64 },
  CFArrayGetValueAtIndex: { args: [FFIType.ptr, FFIType.i64], returns: FFIType.ptr },
  CFDataGetLength: { args: [FFIType.ptr], returns: FFIType.i64 },
  CFDataGetBytePtr: { args: [FFIType.ptr], returns: FFIType.ptr },
  CFStringGetCString: { args: [FFIType.ptr, FFIType.ptr, FFIType.i64, FFIType.u32], returns: FFIType.u8 },
  CFStringCreateWithCString: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.ptr },
} as const

const LIBSYSTEM_SYMBOLS = { dlsym: { args: [FFIType.i64, FFIType.ptr], returns: FFIType.ptr } } as const

function cstring(text: string): Buffer {
  return Buffer.from(`${text}\0`, 'utf8')
}

function isNull(pointer: Pointer | number | null): pointer is null {
  return pointer === null || pointer === 0
}

function openFrameworks() {
  const sec = dlopen(SECURITY, SECURITY_SYMBOLS).symbols
  const cf = dlopen(CORE_FOUNDATION, CF_SYMBOLS).symbols
  const sys = dlopen(LIBSYSTEM, LIBSYSTEM_SYMBOLS).symbols
  const constant = (name: string): Pointer => {
    const address = sys.dlsym(RTLD_DEFAULT, cstring(name))
    if (isNull(address)) throw new Error(`Security.framework has no ${name}`)
    return address
  }
  // kCFTypeArrayCallBacks is a struct; the array wants its address. The
  // authorization tag is a CFStringRef held in a global, so read it.
  const arrayCallbacks = constant('kCFTypeArrayCallBacks')
  const decrypt = read.ptr(constant('kSecACLAuthorizationDecrypt'), 0) as unknown as Pointer
  return { sec, cf, arrayCallbacks, decrypt }
}

type Frameworks = ReturnType<typeof openFrameworks>

let frameworks: Frameworks | null = null

function load(): Frameworks {
  frameworks ??= openFrameworks()
  return frameworks
}

// CoreFoundation hands back tagged pointers (top bit set) for small objects
// such as short strings; they need no release and do not fit a JS number.
const LARGEST_HEAP_POINTER = 2n ** 53n

function readPointer(cell: BigUint64Array): Pointer | null {
  const raw = cell[0] ?? 0n
  if (raw === 0n || raw >= LARGEST_HEAP_POINTER) return null
  return Number(raw) as unknown as Pointer
}

const REQUIREMENT_TEXT_MAX = 4096

/**
 * The code requirement macOS keeps for a trusted program, as text. For an
 * ad-hoc signed program it names the code hash, so it identifies the program
 * wherever its file sits, and a rebuilt program gets a different one. Null
 * when it cannot be read.
 */
function requirementOf(fw: Frameworks, app: Pointer): string | null {
  const requirementCell = new BigUint64Array(1)
  if (fw.sec.SecTrustedApplicationCopyRequirement(app, ptr(requirementCell)) !== 0) return null
  const requirement = readPointer(requirementCell)
  if (requirement === null) return null
  try {
    const textCell = new BigUint64Array(1)
    if (fw.sec.SecRequirementCopyString(requirement, 0, ptr(textCell)) !== 0) return null
    const text = readPointer(textCell)
    if (text === null) return null
    try {
      const out = Buffer.alloc(REQUIREMENT_TEXT_MAX)
      if (fw.cf.CFStringGetCString(text, ptr(out), out.length, CF_STRING_ENCODING_UTF8) === 0) return null
      return out.toString('utf8', 0, out.indexOf(0))
    } finally {
      fw.cf.CFRelease(text)
    }
  } finally {
    fw.cf.CFRelease(requirement)
  }
}

const SECURITY_TOOL = '/usr/bin/security'

/** The path macOS recorded for a trusted program, or null. */
function trustedPath(fw: Frameworks, app: Pointer): string | null {
  const cell = new BigUint64Array(1)
  if (fw.sec.SecTrustedApplicationCopyData(app, ptr(cell)) !== 0) return null
  const data = readPointer(cell)
  if (data === null) return null
  try {
    const length = Number(fw.cf.CFDataGetLength(data))
    const start = fw.cf.CFDataGetBytePtr(data)
    if (length === 0 || isNull(start)) return null
    return Buffer.from(toArrayBuffer(start, 0, length)).toString('utf8').replace(/\0+$/, '')
  } finally {
    fw.cf.CFRelease(data)
  }
}

function selfApplication(fw: Frameworks): Pointer {
  const cell = new BigUint64Array(1)
  const status = fw.sec.SecTrustedApplicationCreateFromPath(null, ptr(cell))
  const app = readPointer(cell)
  if (status !== 0 || app === null) throw new KeychainCallError(status === 0 ? -1 : status)
  return app
}

class KeychainCallError extends Error {
  constructor(readonly code: number) {
    super(`keychain call failed (code ${code})`)
  }
}

/** Finds an item; the caller releases the returned item ref. Reads the value only when `withValue`. */
function findItem(fw: Frameworks, service: string, account: string, withValue: boolean): { code: number; item: Pointer | null; value: string | null } {
  const serviceName = Buffer.from(service, 'utf8')
  const accountName = Buffer.from(account, 'utf8')
  const lengthCell = new Uint32Array(1)
  const dataCell = new BigUint64Array(1)
  const itemCell = new BigUint64Array(1)
  const code = fw.sec.SecKeychainFindGenericPassword(
    null,
    serviceName.length,
    ptr(serviceName),
    accountName.length,
    ptr(accountName),
    withValue ? ptr(lengthCell) : null,
    withValue ? ptr(dataCell) : null,
    ptr(itemCell),
  )
  if (code !== 0) return { code, item: null, value: null }
  const item = readPointer(itemCell)
  if (!withValue) return { code, item, value: null }
  const data = readPointer(dataCell)
  if (data === null) return { code, item, value: '' }
  const length = lengthCell[0] ?? 0
  try {
    const view = new Uint8Array(toArrayBuffer(data, 0, length))
    const value = Buffer.from(view).toString('utf8')
    view.fill(0)
    return { code, item, value }
  } finally {
    fw.sec.SecKeychainItemFreeContent(null, data)
  }
}

function releaseIfSet(fw: Frameworks, ref: Pointer | null): void {
  if (ref !== null) fw.cf.CFRelease(ref)
}

function create(fw: Frameworks, service: string, account: string, value: string): KeychainCreate {
  const owned: Pointer[] = []
  try {
    const app = selfApplication(fw)
    owned.push(app)
    const appList = new BigUint64Array([BigInt(app as unknown as number)])
    const trusted = fw.cf.CFArrayCreate(null, ptr(appList), 1, fw.arrayCallbacks)
    if (isNull(trusted)) return { ok: false, code: -1 }
    owned.push(trusted)
    const label = fw.cf.CFStringCreateWithCString(null, cstring(`Kinfold ${account}`), CF_STRING_ENCODING_UTF8)
    if (isNull(label)) return { ok: false, code: -1 }
    owned.push(label)
    const accessCell = new BigUint64Array(1)
    const accessStatus = fw.sec.SecAccessCreate(label, trusted, ptr(accessCell))
    const access = readPointer(accessCell)
    if (accessStatus !== 0 || access === null) return { ok: false, code: accessStatus === 0 ? -1 : accessStatus }
    owned.push(access)

    const serviceBytes = Buffer.from(service, 'utf8')
    const accountBytes = Buffer.from(account, 'utf8')
    const labelBytes = Buffer.from(`Kinfold ${account}`, 'utf8')
    const attributes = Buffer.alloc(ATTRIBUTE_SIZE * 3)
    const put = (index: number, tag: number, bytes: Buffer) => {
      attributes.writeUInt32LE(tag, index * ATTRIBUTE_SIZE)
      attributes.writeUInt32LE(bytes.length, index * ATTRIBUTE_SIZE + 4)
      attributes.writeBigUInt64LE(BigInt(ptr(bytes) as unknown as number), index * ATTRIBUTE_SIZE + 8)
    }
    put(0, SERVICE_ATTR, serviceBytes)
    put(1, ACCOUNT_ATTR, accountBytes)
    put(2, LABEL_ATTR, labelBytes)
    const list = Buffer.alloc(16)
    list.writeUInt32LE(3, 0)
    list.writeBigUInt64LE(BigInt(ptr(attributes) as unknown as number), 8)

    const secret = Buffer.from(value, 'utf8')
    const itemCell = new BigUint64Array(1)
    try {
      const status = fw.sec.SecKeychainItemCreateFromContent(GENERIC_PASSWORD_CLASS, ptr(list), secret.length, ptr(secret), null, access, ptr(itemCell))
      releaseIfSet(fw, readPointer(itemCell))
      return status === 0 ? { ok: true } : { ok: false, code: status }
    } finally {
      secret.fill(0)
    }
  } catch (error: unknown) {
    return { ok: false, code: error instanceof KeychainCallError ? error.code : -1 }
  } finally {
    for (const ref of owned.reverse()) fw.cf.CFRelease(ref)
  }
}

interface ItemAccess {
  /** Programs the decrypt entries trust; 0 with `anyone` when a list is absent. */
  trusted: number
  /** Of those, how many have this program's code requirement. */
  self: number
  securityTool: boolean
  anyone: boolean
}

/** The item's decrypt access, read without its value; null when there is no item or the list cannot be read. */
function accessOf(fw: Frameworks, service: string, account: string): ItemAccess | null {
  const found = findItem(fw, service, account, false)
  if (found.code !== 0 || found.item === null) return null
  const owned: Pointer[] = [found.item]
  try {
    const accessCell = new BigUint64Array(1)
    if (fw.sec.SecKeychainItemCopyAccess(found.item, ptr(accessCell)) !== 0) return null
    const access = readPointer(accessCell)
    if (access === null) return null
    owned.push(access)
    const acls = fw.sec.SecAccessCopyMatchingACLList(access, fw.decrypt)
    if (isNull(acls)) return null
    owned.push(acls)
    const app = selfApplication(fw)
    owned.push(app)
    const self = requirementOf(fw, app)
    if (self === null) return null
    const result: ItemAccess = { trusted: 0, self: 0, securityTool: false, anyone: false }
    for (let index = 0; index < Number(fw.cf.CFArrayGetCount(acls)); index++) {
      const acl = fw.cf.CFArrayGetValueAtIndex(acls, index)
      if (isNull(acl)) continue
      const appsCell = new BigUint64Array(1)
      const descriptionCell = new BigUint64Array(1)
      const promptCell = new Uint16Array(1)
      if (fw.sec.SecACLCopyContents(acl, ptr(appsCell), ptr(descriptionCell), ptr(promptCell)) !== 0) return null
      releaseIfSet(fw, readPointer(descriptionCell))
      const apps = readPointer(appsCell)
      // No list at all means every program may read the item.
      if (apps === null) {
        result.anyone = true
        continue
      }
      owned.push(apps)
      for (let at = 0; at < Number(fw.cf.CFArrayGetCount(apps)); at++) {
        const entry = fw.cf.CFArrayGetValueAtIndex(apps, at)
        if (isNull(entry)) continue
        result.trusted++
        if (requirementOf(fw, entry) === self) result.self++
        if (trustedPath(fw, entry) === SECURITY_TOOL) result.securityTool = true
      }
    }
    return result
  } finally {
    for (const ref of owned.reverse()) fw.cf.CFRelease(ref)
  }
}

/** The real binding. Loads the frameworks on first use, so building one on another OS costs nothing. */
export function securityFrameworkApi(): KeychainApi {
  return {
    locks: true,
    find: (service, account) => {
      const fw = load()
      const found = findItem(fw, service, account, true)
      releaseIfSet(fw, found.item)
      if (found.code !== 0) return { status: findStatusOf(found.code), code: found.code }
      return { status: 'ok', value: found.value ?? '' }
    },
    exists: (service, account) => {
      const fw = load()
      const found = findItem(fw, service, account, false)
      releaseIfSet(fw, found.item)
      if (found.code === 0) return true
      if (found.code === ERR_ITEM_NOT_FOUND) return false
      return { code: found.code }
    },
    createLocked: (service, account, value) => create(load(), service, account, value),
    remove: (service, account) => {
      const fw = load()
      const found = findItem(fw, service, account, false)
      if (found.code === ERR_ITEM_NOT_FOUND) return 'missing'
      if (found.code !== 0 || found.item === null) return { code: found.code }
      try {
        const status = fw.sec.SecKeychainItemDelete(found.item)
        return status === 0 ? 'removed' : { code: status }
      } finally {
        fw.cf.CFRelease(found.item)
      }
    },
    trustsOnlySelf: (service, account) => {
      const access = accessOf(load(), service, account)
      if (access === null) return null
      return !access.anyone && access.trusted === 1 && access.self === 1
    },
    trustsSecurityTool: (service, account) => {
      const access = accessOf(load(), service, account)
      return access === null ? null : access.anyone || access.securityTool
    },
    setInteraction: (allowed) => {
      load().sec.SecKeychainSetUserInteractionAllowed(allowed ? 1 : 0)
    },
  }
}

