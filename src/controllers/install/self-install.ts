// `kinfold install` puts the running program at <dataDir>/bin/kinfold, the
// fixed path every host entry names. A release build is checked against the
// signed SHA256SUMS of the release it came from before any other step can change
// the machine; a development build skips that check and says so. The copy goes
// through a temp file in the bin folder, is fsynced and made executable, then
// renamed, so a failure never leaves the old program half replaced; the bin
// folder is then fsynced so the rename itself survives a power loss.

import { createHash } from 'node:crypto'
import { chmodSync, closeSync, copyFileSync, createReadStream, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readEnv } from '../../system/env-names'
import { fsyncDirectory } from '../../system/fs/atomic'
import { compareVersions, parseVersion } from '../update/version-order'
import { SIGNATURE_SUFFIX, isSignedRelease } from '../../system/release-key'
import { VERSION } from '../../system/version'
import type { InstallEnv } from '../../resources/install-plan/env'
import { programFilesOf } from './program-files'
import type { Action } from '../../resources/install-plan/action'

export const DEVELOPMENT_VERSION = '0.0.0-dev'
export const RELEASE_BASE = 'https://github.com/yahyafakhroji/kinfold/releases/download'
export const SUMS_TIMEOUT_MS = 30_000
/** The five release files take a few hundred bytes; a megabyte is not the checksum list. */
export const MAX_SUMS_BYTES = 1_000_000
/** An Ed25519 signature is 88 characters of base64. */
const MAX_SIGNATURE_BYTES = 1_000

export const PROGRAM_MODE = 0o755
const PROGRAM_DIR_MODE = 0o700
const SUMS_LINE = /^([0-9a-f]{64}) {2}([^\s/\\]+)$/
const ASSET_NAMES: Readonly<Record<string, string>> = {
  'darwin-arm64': 'kinfold-darwin-arm64',
  'darwin-x64': 'kinfold-darwin-x64',
  'linux-x64': 'kinfold-linux-x64',
  'linux-arm64': 'kinfold-linux-arm64',
  'win32-x64': 'kinfold-windows-x64.exe',
}

/** The release file for this platform and architecture; null where Kinfold has no build. */
export function releaseAssetName(platform: string, arch: string): string | null {
  return ASSET_NAMES[`${platform}-${arch}`] ?? null
}

/**
 * Hash and plain file name pairs, nothing else. A path, an upper case or short
 * hash, a single space or a repeated name makes the whole file unusable,
 * because a checksum list that is almost right is not something to install from.
 * A list generated on Windows carries CRLF; that ending is the only tolerance.
 */
export function parseSha256Sums(text: string): Map<string, string> {
  const sums = new Map<string, string>()
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  if (lines.length === 0) throw new Error('SHA256SUMS holds no entries; nothing was written')
  for (const raw of lines) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    const match = SUMS_LINE.exec(line)
    const hash = match?.[1]
    const name = match?.[2]
    if (hash === undefined || name === undefined || name === '.' || name === '..') {
      throw new Error('SHA256SUMS is malformed; nothing was written')
    }
    if (sums.has(name)) throw new Error(`SHA256SUMS names ${name} twice; nothing was written`)
    sums.set(name, hash)
  }
  return sums
}

/** Streams the file, so a compiled program is never read whole into memory. */
export async function fileSha256(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

/** True only when the file is the one the list names; a missing file is a mismatch too. */
export async function verifyProgram(path: string, assetName: string, sumsText: string): Promise<boolean> {
  const expected = parseSha256Sums(sumsText).get(assetName)
  if (expected === undefined) return false
  try {
    return (await fileSha256(path)) === expected
  } catch {
    return false
  }
}

/**
 * The GitHub release of this version, or the release candidate's own list. The
 * override exists so a candidate can be checked before its release exists; a
 * final version always comes from GitHub, even when the variable is set.
 */
/** A release candidate ends in -rc.<n>; a name that merely contains it is not one. */
const RELEASE_CANDIDATE = /-rc\.\d+$/

export function releaseSumsUrl(envVars: Readonly<Record<string, string | undefined>> = {}, version: string = VERSION): string {
  const override = readEnv(envVars, 'RELEASE_SUMS_URL')
  if (override !== undefined && RELEASE_CANDIDATE.test(version)) return override
  return `${RELEASE_BASE}/v${version}/SHA256SUMS`
}

function readSumsFile(url: string): string {
  let path: string
  let size: number
  try {
    path = fileURLToPath(url)
    size = statSync(path).size
  } catch {
    throw new Error('could not read SHA256SUMS; nothing was written')
  }
  if (size > MAX_SUMS_BYTES) throw new Error('the SHA256SUMS file is far larger than the release; nothing was written')
  try {
    return readFileSync(path, 'utf8')
  } catch {
    throw new Error('could not read SHA256SUMS; nothing was written')
  }
}

type ReleaseSource = Pick<InstallEnv, 'fetch' | 'envVars' | 'releaseKeys'>

async function fetchText(env: ReleaseSource, url: string, what: string, maxBytes: number): Promise<string> {
  let response: Response
  try {
    response = await env.fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(SUMS_TIMEOUT_MS) })
  } catch (error: unknown) {
    throw new Error(`could not download ${what} (${error instanceof Error ? error.name : 'error'}); nothing was written`)
  }
  if (!response.ok) throw new Error(`the ${what} download answered ${response.status}; nothing was written`)
  if (Number(response.headers.get('content-length') ?? 0) > maxBytes) {
    throw new Error(`the ${what} download is far larger than the release; nothing was written`)
  }
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (bytes.length > maxBytes) throw new Error(`the ${what} download is far larger than the release; nothing was written`)
  return new TextDecoder().decode(bytes)
}

async function fetchSums(env: ReleaseSource, url: string): Promise<string> {
  let protocol: string
  try {
    protocol = new URL(url).protocol
  } catch {
    throw new Error('could not read SHA256SUMS; the URL is not valid')
  }
  return protocol === 'file:' ? readSumsFile(url) : fetchText(env, url, 'SHA256SUMS', MAX_SUMS_BYTES)
}

/**
 * The checksum list of a release, refused unless a release key signed it for
 * this version. Only a candidate's override skips the signature: that list was
 * written by the build under test, before any release exists to sign.
 */
export async function fetchReleaseSums(env: ReleaseSource, version: string): Promise<string> {
  const url = releaseSumsUrl(env.envVars ?? {}, version)
  const sums = await fetchSums(env, url)
  if (url !== releaseSumsUrl({}, version)) return sums
  const signature = await fetchText(env, `${url}${SIGNATURE_SUFFIX}`, 'SHA256SUMS signature', MAX_SIGNATURE_BYTES)
  if (!isSignedRelease(version, sums, signature, env.releaseKeys)) throw new Error('the SHA256SUMS signature does not match this release; nothing was written')
  return sums
}

export interface ProgramCheckOptions {
  source: string
  dryRun: boolean
  /** The release version; the CLI leaves it out so src/system/version.ts decides. */
  version?: string
}

export interface ProgramCheck {
  /** The running program's hash, taken once for the whole run. */
  sourceHash: string
  assetName: string | null
  /** null when a dry run may not fetch; the copy refuses without a hash. */
  expectedSha256: string | null
  check: boolean
}

export interface ProgramInstallOptions extends ProgramCheckOptions {
  /** The answer from checkProgram, taken before any change; computed here when absent. */
  check?: ProgramCheck
}

export interface ProgramInstallPlan {
  actions: Action[]
}

async function sameFile(path: string, hash: string): Promise<boolean> {
  try {
    return existsSync(path) && (await fileSha256(path)) === hash
  } catch {
    return false
  }
}

async function differs(path: string, expected: string): Promise<boolean> {
  try {
    return !existsSync(path) || (await fileSha256(path)) !== expected
  } catch {
    return true
  }
}

/**
 * The release check for the running program, before the rename migration or any
 * other step can change the machine. A real release run hashes the program once
 * and compares it with its SHA256SUMS; a mismatch or a failed fetch throws here.
 * The plan reuses this answer, so it never fetches or hashes the source again.
 * A dry run may not fetch, so it only knows the running hash; the plan then
 * compares the installed file with the running one.
 */
export async function checkProgram(env: InstallEnv, options: ProgramCheckOptions): Promise<ProgramCheck | null> {
  if (env.mode.kind !== 'program') return null
  const version = options.version ?? VERSION
  const arch = env.arch ?? process.arch
  const assetName = releaseAssetName(env.platform, arch)
  const development = version === DEVELOPMENT_VERSION
  const sourceHash = await fileSha256(options.source)
  // The installed program running again: nothing will be copied, and the copy in
  // place was checked when it was installed, so this run needs no network.
  if (await sameFile(env.mode.binPath, sourceHash)) return { sourceHash, assetName, expectedSha256: sourceHash, check: !development }
  if (!development && assetName === null) throw new Error(`no release build for ${env.platform}-${arch}`)
  if (development) {
    env.out('program: the release checksum check is skipped for the development version')
    return { sourceHash, assetName, expectedSha256: sourceHash, check: false }
  }
  if (options.dryRun) return { sourceHash, assetName, expectedSha256: null, check: true }
  const text = await fetchReleaseSums(env, version)
  const expected = assetName === null ? undefined : parseSha256Sums(text).get(assetName)
  if (expected === undefined || sourceHash !== expected) throw new Error('program does not match the release checksums')
  return { sourceHash, assetName, expectedSha256: expected, check: true }
}

const INSTALLED_VERSION_TIMEOUT_MS = 5_000

/** What the installed program says its version is; null when it does not answer with one. */
async function installedVersion(env: InstallEnv, binPath: string): Promise<string | null> {
  if (!existsSync(binPath)) return null
  try {
    const result = await env.run({ argv: [binPath, '--version'], timeoutMs: INSTALLED_VERSION_TIMEOUT_MS })
    if (result.exitCode !== 0 || result.timedOut === true) return null
    const text = result.stdout.trim()
    return parseVersion(text) === null ? null : text
  } catch {
    return null
  }
}

/**
 * The install-program step, in program mode only. The check passed in was taken
 * before the plan was built, so a mismatch has already stopped the install with
 * nothing changed.
 */
export async function programInstallActions(env: InstallEnv, options: ProgramInstallOptions): Promise<ProgramInstallPlan> {
  if (env.mode.kind !== 'program') return { actions: [] }
  const check = options.check ?? (await checkProgram(env, options))
  if (check === null) return { actions: [] }
  const destination = env.mode.binPath
  const expected = check.expectedSha256 ?? check.sourceHash
  if (!(await differs(destination, expected))) return { actions: [] }
  // npx and bunx reuse a cached package, so the running program can be older
  // than one kinfold update put in place; copying it would be a downgrade.
  const running = options.version ?? VERSION
  const installed = await installedVersion(env, destination)
  if (installed !== null && parseVersion(running) !== null && compareVersions(installed, running) > 0) {
    // npx cannot fetch a development build, so pointing one there would not get it installed.
    if (running === DEVELOPMENT_VERSION) env.out(`program: ${destination} is ${installed}, newer than this development build; kept it. Remove ${destination} first to install this build`)
    else env.out(`program: ${destination} is ${installed}, newer than this one (${running}); kept it. Run npx kinfold@latest to use the newest`)
    return { actions: [] }
  }
  return {
    actions: [{ kind: 'install-program', from: options.source, to: destination, assetName: check.assetName, expectedSha256: check.expectedSha256, check: check.check }],
  }
}

/**
 * Copy the running program into place through a temp file: fsync makes the
 * bytes durable before the replace, and the replace is the only step that
 * replaces the old program, so a failure before it leaves that program as it was.
 * The temp file is hashed after the copy, so a source replaced in between is
 * refused rather than installed unchecked.
 */
export async function installProgram(env: InstallEnv, action: Extract<Action, { kind: 'install-program' }>): Promise<void> {
  const expected = action.expectedSha256
  if (expected === null) throw new Error('program does not match the release checksums')
  if (!(await differs(action.to, expected))) {
    env.out(`program: ${action.to} already matches ${action.check ? 'the release checksum' : 'the running program'}`)
    return
  }
  const dir = dirname(action.to)
  mkdirSync(dir, { recursive: true, mode: PROGRAM_DIR_MODE })
  const temp = join(dir, `.kinfold-tmp-${process.pid}`)
  try {
    copyFileSync(action.from, temp)
    const fd = openSync(temp, 'r+')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    const copied = await fileSha256(temp)
    if (copied !== expected) {
      throw new Error(action.check ? 'program does not match the release checksums' : 'the running program changed while install ran')
    }
    chmodSync(temp, PROGRAM_MODE)
    programFilesOf(env).replace(temp, action.to)
  } catch (error: unknown) {
    rmSync(temp, { force: true })
    throw error
  }
  // The service starts this path next; without the folder flush a power loss
  // could bring back the old name entry after the new program was reported in place.
  fsyncDirectory(dir, { platform: env.platform, fsyncDir: env.fsyncDir })
}
