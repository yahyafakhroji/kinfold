// The interfaces the install environment names: the prompts and terminal a
// command talks through, the background service, the disk and data dir
// checks and the program files. Their implementations live with the
// installer in controllers/install; this file holds only the shapes, so the
// environment and the code below the controllers can name them.

import type { ModeChange } from './action'
import type { InstallEnv } from './env'
import type { TextEncoding } from './files'

export type Key =
  | { name: 'up' | 'down' | 'left' | 'right' | 'space' | 'enter' | 'backspace' | 'tab' | 'escape' | 'ctrl-c' | 'ctrl-d' }
  | { name: 'char'; char: string }

export interface TerminalIO {
  keys(): AsyncIterable<Key>
  write(text: string): void
  setRaw(on: boolean): void
}

export interface Choice<T extends string> {
  value: T
  label: string
  hint?: string
  /** A caution about a choice that can still be taken; shown on its row whether or not the row is focused. */
  warn?: string
  /** Why the choice cannot be taken; a disabled choice is shown but skipped. */
  disabled?: string
  /** A group's title, with no hint or reason: clack draws it as a disabled rule row (── Title ──). It is skipped like a disabled row (never focused, never the initial row, never returned). */
  heading?: true
}

/** How a row reads at a glance: fine, worth a look, broken, or no mark at all. */
export type Mark = 'ok' | 'warn' | 'fail' | 'none'

export interface Row {
  mark: Mark
  text: string
}

/** One bar for a run of steps. */
export interface Progress {
  /** The next step starts; its short label sits beside the bar. */
  step(label: string): void
  /** A line shown above the bar while it runs. */
  note(line: string, mark?: Mark): void
  done(message: string): void
  fail(message: string): void
}

/** A wait with no count: a download, a check. */
export interface Busy {
  /** What the spinner says from now on. */
  label(text: string): void
  /** A line shown above the spinner while it runs. */
  note(line: string, mark?: Mark): void
  done(message: string): void
  fail(message: string): void
}

/** What a command says. Both renderers implement it; neither asks anything. */
export interface Output {
  /** True for a terminal frame; false for plain lines. */
  readonly framed: boolean
  intro(title: string): void
  outro(message: string): void
  /** The last line of a run the person stopped. */
  cancelled(message: string): void
  /** One line of running text. */
  say(line: string): void
  warn(line: string): void
  error(line: string): void
  /** A titled group of rows, each with its mark. */
  section(title: string, rows: readonly Row[]): void
  progress(total: number): Progress
  busy(label: string): Busy
}

/** The questions, which only a terminal can answer. */
export interface Prompts extends Output {
  select<T extends string>(question: string, choices: readonly Choice<T>[], initial: T): Promise<T>
  multiSelect<T extends string>(question: string, choices: readonly Choice<T>[], initial: readonly T[]): Promise<T[]>
  text(question: string, initial: string, validate?: (value: string) => string | null): Promise<string>
  /** A line typed without echo, for a key or a recovery code. */
  password(question: string): Promise<string>
  confirm(question: string, initial: boolean): Promise<boolean>
  /** A display-only line: the label, the value and a note; takes no input. */
  locked(label: string, value: string, note: string): void
}

export interface CommandBusy {
  /** What the spinner says while the wait goes on. */
  label(text: string): void
  /** Ends the wait; the last line the command printed becomes the result line. */
  done(): void
  fail(): void
}

/** What a command can draw beyond lines. Present only on a terminal run, so `env.ui === undefined` is the plain path. */
export interface CommandUi {
  section(title: string, rows: readonly Row[]): void
  busy(label: string): CommandBusy
  error(line: string): void
  /** A yes or no, with the answer Enter gives. */
  confirm(question: string, initial: boolean): Promise<boolean>
  /** The run's last line: the command to run next. */
  next(line: string): void
}

export type ServiceStep = 'start' | 'stop'

export interface ServiceControl {
  /** Shown to the user: "LaunchAgent". */
  readonly label: string
  /** The service's config file exists. */
  isConfigured(): boolean
  /** The OS has the service loaded. */
  isRunning(): Promise<boolean>
  /**
   * The OS still knows the service though nothing of it runs, as a scheduled
   * task does between runs; uninstall removes it then. Absent where a
   * registered service is always a loaded one.
   */
  isRegistered?(): Promise<boolean>
  /** Loads and starts it; retries the busy exit as the install plan does. */
  start(): Promise<void>
  /** Stops and unloads it; resolves once the OS no longer runs it. */
  stop(): Promise<void>
  /** The data folder the service config names; null when not configured. */
  configuredDataDir(): string | null
  /** KINFOLD_PORT in the service config; null when unset. */
  configuredPort(): number | null
  /** Pids and command names holding a file, for a refusal message; '' when unknown. */
  fileHolders(path: string): Promise<string>
  /** The config file install writes; null where this service has none yet. */
  configPath(): string | null
  /** That file's content for this port; null where configPath is null. */
  configContent(port: number): string | null
  /** How install writes that file; absent means UTF-8. */
  readonly configEncoding?: TextEncoding
  /**
   * A second file the daemon reads at start, written and removed with the
   * config; a change to it restarts the daemon like a config change. Only the
   * scheduled task has one, its PATH, since task XML carries no environment.
   */
  sidecar?(): { path: string; content: string } | null
  /** The dry-run line for a step: the launchctl argv on macOS. */
  describe(step: ServiceStep): string
  /** Why install cannot set the service up here, for the manual-start line; null when it can. */
  unavailableReason(): string | null
}

export type DiskEncryptionState =
  | { kind: 'on' }
  | { kind: 'off'; advice: string }
  | { kind: 'unknown'; detail: string }
  /** No check exists here: status prints no line. */
  | { kind: 'cannot-check' }

export interface DiskEncryptionCheck {
  /** "FileVault", "LUKS", "BitLocker". */
  readonly name: string
  check(env: InstallEnv): Promise<DiskEncryptionState>
}

export interface DataDirAccess {
  /** install: chmod fixes and the symlinks left alone. Windows: none, since install does not change ACLs. */
  plannedFixes(dataDir: string): { changes: ModeChange[]; symlinks: string[] }
  /** kinfold status: the folder's lines. Async, since an ACL read spawns a tool. */
  statusLines(dataDir: string): Promise<string[]>
}

export interface ProgramFiles {
  /** Puts the verified temp file at target. POSIX: renameSync. */
  replace(temp: string, target: string): void
  /** Removes the bin folder; returns the paths it had to leave behind. POSIX: a recursive remove, []. */
  removeBinDir(dir: string): string[]
}
