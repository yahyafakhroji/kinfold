// The steps an install or uninstall plan is made of. The runner that prints
// and applies them lives in controllers/install/plan.ts; the agent profiles
// and the plan builders below it name only this type.

import type { EmbeddedAssets } from '../../system/runtime/embedded'
import type { KeyStoreRecord } from '../secrets/key-store-record'
import type { DisplayChange } from '../store/display-settings'
import type { ObserverSettingsInput } from '../store/observer-settings-store'
import type { EmbeddingSettings } from '../vectors/embedding-settings'
import type { Vec0Asset } from '../vectors/vec0-release'
import type { TextEncoding } from './files'
import type { ServiceStep } from './ports'
import type { InstallRecord } from './setup/record'

export interface ModeChange {
  /** Relative to the data dir; "." is the dir itself. */
  path: string
  kind: 'dir' | 'file'
  from: number
  to: number
}

export type UserPathChange = 'add' | 'remove'

export type Action =
  | { kind: 'mkdir'; path: string; mode: number }
  | { kind: 'chmod'; dataDir: string; change: ModeChange }
  | { kind: 'touch'; path: string; mode: number }
  | { kind: 'backup'; from: string; to: string }
  /**
   * `before`, when given, is the file's text as the plan read it (null: there was no file), for a file the user or an
   * agent also edits. The write is refused if the file no longer reads that way: `content` was merged from that text,
   * so writing it would drop whatever was saved in between.
   */
  | { kind: 'write'; path: string; content: string; mode: number; summary: string; encoding?: TextEncoding; before?: string | null }
  /** recursive: a directory and everything in it (hmac.d/ on --remove-hmac-keys). */
  /** install.json, merged with what is on disk at the moment of the write (writeInstallRecord). */
  | { kind: 'install-record'; path: string; dataDir: string; record: InstallRecord; summary: string }
  | { kind: 'remove'; path: string; summary: string; recursive?: boolean }
  /** <dataDir>/bin, through the platform's program files: a file a running program holds is named and left. */
  | { kind: 'remove-program-dir'; path: string; summary: string }
  /** A start or stop through the platform's service; description is its dry-run line, filled at plan time. */
  | { kind: 'service'; step: ServiceStep; description: string }
  /** A host CLI call such as `claude mcp add-json`; argv holds no secret, so it prints whole. */
  | { kind: 'command'; argv: readonly string[]; summary: string; whenMissing?: string }
  /** Swaps our Claude Code MCP entry: remove, add the new one, and put `previous` back if the add fails. Neither entry holds a secret. */
  | { kind: 'claude-mcp-replace'; previous: Record<string, unknown>; next: Record<string, unknown> }
  | { kind: 'wait-takeover'; pid: number | null; port: number }
  | { kind: 'wait-health' }
  | { kind: 'settings-put'; input: ObserverSettingsInput }
  /** The display switches named by a flag (--show-recall, --holdout and their opposites), sent to the running daemon. */
  | { kind: 'display-put'; change: DisplayChange }
  | { kind: 'embedding-put'; settings: EmbeddingSettings }
  /** description: the store's own dry-run text, filled at plan time; the value prints as <hidden>. */
  | { kind: 'secret-set'; ref: string; value: string; description: string }
  | { kind: 'secret-delete'; ref: string; description: string; summary?: string }
  /** Removed only after a key store read-back and a master-mode /health; else kept with the reason. */
  | { kind: 'remove-hmac-backup'; path: string; storeLabel: string }
  /** hmac.key written back from the key store's hmac-legacy before the HMAC entries go. */
  | { kind: 'restore-hmac-legacy'; path: string; storeLabel: string }
  /** --remove-hmac-keys stops here while any daemon answers /health; a hand-started one would write a new sub-key afterwards. */
  | { kind: 'hmac-daemon-down'; pid: number | null; port: number }
  /** A kept install backup, removed only when it equals hmac.key on disk (restored by then); else kept. */
  | { kind: 'remove-redundant-hmac-backup'; path: string; legacyPath: string }
  /** The pinned sqlite-vec build, downloaded and hash-checked twice before it is written. */
  | { kind: 'install-vec0'; path: string; asset: Vec0Asset }
  /** The sqlite-vec build the program carries, checked against its recorded hash before it is written. */
  | { kind: 'install-vec0-embedded'; path: string; asset: EmbeddedAssets['vec0'] }
  /** sqlite3mc built here from the pinned amalgamation; every process opens the store through it. */
  | { kind: 'install-sqlite3mc'; path: string }
  /** The sqlite3mc build the program carries, checked against its recorded hash before it is written. */
  | { kind: 'install-sqlite3mc-embedded'; path: string; asset: EmbeddedAssets['sqlite3mc'] }
  /** The running program copied to <dataDir>/bin, after its release checksum was checked. */
  | { kind: 'install-program'; from: string; to: string; assetName: string | null; expectedSha256: string | null; check: boolean }
  /**
   * db-key for a store the daemon has yet to create, added without replacing any entry: made at run time,
   * or `key`, the one whose recovery code was shown (it prints as <hidden>).
   */
  | { kind: 'create-db-key'; path: string; storeLabel: string; key?: string }
  /** --no-encrypt on a new store: an empty plaintext store, made before the daemon could create it encrypted. */
  | { kind: 'create-plain-store'; path: string }
  /** key-store.json: the store chosen at install, which every later process opens without probing. */
  | { kind: 'record-key-store'; path: string; record: KeyStoreRecord }
  /** Rename migration: bootout dev.shared-agent-memory.daemon when launchd has it loaded. */
  | { kind: 'stop-legacy-agent'; uid: number }
  /** Rename migration: stops here while any daemon answers /health; it would keep writing to the store being moved. */
  | { kind: 'migration-daemon-down'; port: number; waitMs: number }
  /** Rename migration: the old service's value created under kinfold (never replacing one) and read back equal; a different kinfold value throws. */
  | { kind: 'copy-keychain-entry'; ref: string }
  /** macOS: the item made again so only this program reads it without a dialog (keychain-migrate.ts); a failure keeps the original. */
  | { kind: 'lock-keychain-item'; account: string }
  /** Rename migration: one renameSync, then a symlink at `from` pointing to `to`; linkOnly when the rename ran already. */
  | { kind: 'move-data-dir'; from: string; to: string; linkOnly?: boolean }
  /** Rename migration: the old service's entry deleted, only while the kinfold copy reads back equal. */
  | { kind: 'remove-legacy-keychain-entry'; ref: string }
  /** ~/.local/bin/kinfold as a link to the installed program; never over a file that is not that link. */
  | { kind: 'link-command'; path: string; target: string }
  /** That link removed, only while it still points at `target`. */
  | { kind: 'unlink-command'; path: string; target: string }
  /** <dataDir>\bin added to or taken off the user PATH in HKCU, and open programs told. */
  | { kind: 'windows-user-path'; change: UserPathChange; dir: string }
