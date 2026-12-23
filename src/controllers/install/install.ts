// `kinfold install`: read the machine as it is, ask the setup questions (or take
// the flags and saved values), then build one plan from the answers (data dir
// modes, the key store record, the HMAC key migration, the pinned sqlite-vec build, the key store, the
// agents' wiring and unwiring, the LaunchAgent, settings through the daemon,
// install.json) and print or apply it (setup/apply.ts). A daemon
// that answers /health but was not started by our LaunchAgent stops the
// install before anything changes, so there are never two writers; under
// --takeover the install waits for the user to stop it and never kills it.

import { centralModeOf } from '../../resources/central/mode'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { deprecationLines, envName, legacyName, readEnv } from '../../system/env-names'
import { DEFAULT_PORT } from '../daemon/port'
import { LEGACY_LAUNCH_AGENT_LABEL } from '../../system/names'
import type { EmbeddedAssets } from '../../system/runtime/embedded'
import type { KeyStore, KeyStoreKind, KeyStoreModule } from '../../resources/secrets/key-store'
import { DAEMON_INFO_FILE, DATA_DIR_MODE, DATA_FILE_MODE } from '../../resources/store/data-dir'
import { observerMode } from '../../resources/observer/types'
import type { ObserverSettingsInput, ObserverSettingsRow } from '../../resources/store/observer-settings-store'
import { type Health, checkHealth, getObserverSettings, readDaemonInfo, waitForStart } from './daemon-client'
import { dataDirAccessFor } from './access/check'
import { setupDbKeyActions } from './db-encryption'
import { type HostDetection, type InstallHost, detectHosts, selectedHosts } from './detect'
import { isFoldedAbsent } from '../../plugins/agents/detectors'
import { duplicateWarning, findDuplicateWiring } from './duplicates'
import { type InstallEnv, errorMessage, installPaths, noticeOf, platformOf } from '../../resources/install-plan/env'
import { entryCommand } from '../../resources/install-plan/entry'
import { type InstallKeyStore, chooseInstallKeyStore, keyStoreOf, keyStoreRecordActions, refusalLines, secretSetAction } from './key-store-choice'
import { describeTextChange, readTextOrNull } from '../../resources/install-plan/files'
import { isAgentLoaded, legacyPrintArgv } from './launch-agent'
import { readDisplayFile } from '../../resources/context/display-file'
import type { DisplayChange } from '../../resources/store/display-settings'
import type { EmbeddingSettings } from '../../resources/vectors/embedding-settings'
import { ChoiceError, type ChoiceOptions, type ObserverChoice } from './observer-choice'
import { providersOf, sameFallback } from './observer-fallback'
import { hmacMigrationActions } from './hmac-migration'
import { keychainAccounts, keychainLockActions } from './keychain-lock'
import { hostVersionActions } from '../../plugins/agents/host-wiring'
import { managedServiceOf, serviceOf } from './service/control'
import type { Prompts, ServiceControl, ServiceStep } from '../../resources/install-plan/ports'
import { type PathFlag, type PathPlan, planPathSetup } from './path-setup'
import { type PlanListener, linesListener, runPlan, shortLabel, stopCommand } from './plan'
import type { Action } from '../../resources/install-plan/action'
import { PromptCancelled } from './prompt/prompts'
import { uiFor } from './prompt/ui'
import type { FramedView } from './setup/framed-view'
import { openSession } from './setup/session'
import { type ProgramCheck, checkProgram, fileSha256, programInstallActions } from './self-install'
import { migrationFailureNote, renameMigrationActions } from './rename-migration'
import { applySetup } from './setup/apply'
import { type SetupState, readSetupState } from './setup/prefill'
import { INSTALL_RECORD_FILE, type InstallRecord, type UpdateLevel, agentHomesOf, installRecordAction, readInstallRecord } from '../../resources/install-plan/setup/record'
import { type UpdateLockDeps, acquireUpdateLock, updateLockHolder } from '../update/lock'
import { type FolderTarget, type SetupAnswers, type SetupFlags, runWizard } from './setup/wizard'
import { sqlite3mcInstallActions } from './sqlite3mc-install'
import { hostUnwireActions } from './uninstall'
import { vec0InstallActions } from './vec0-install'
import { envForDataDir } from '../cli/data-dir-env'
import { builtProfiles, hasWiring, overlapPlan, overlapState, overlapWiring, profileOf } from '../../plugins/agents/install-profiles'
import { VERSION } from '../../system/version'
import { isPrerelease } from '../update/enabled'
import { wslInstall } from '../wsl/entry'

export const EXIT_OK = 0
export const EXIT_FAILED = 1
export const EXIT_USAGE = 2
/** Another daemon owns the port. */
export const EXIT_BLOCKED = 3

const DIR_MODE = 0o755
const FILE_MODE = 0o644

export interface InstallOptions extends ChoiceOptions {
  hosts: readonly InstallHost[] | null
  takeover: boolean
  /** The running program to place in <dataDir>/bin; the CLI leaves it out so process.execPath is used. */
  programSource?: string
  /** The release version to check against; the CLI leaves it out so src/system/version.ts decides. */
  releaseVersion?: string
  /** The build's OpenCode plugin bundle; tests inject one because a checkout carries no embedded assets. */
  opencodeAssets?: EmbeddedAssets | null
  /** Test seam for the key store modules install probes and opens; default the real ones. */
  keyStoreModules?: Readonly<Record<KeyStoreKind, KeyStoreModule>>
  /** --data-dir as given; on an installed machine only the installed folder is accepted. */
  dataDirFlag?: string | null
  noEncrypt?: boolean
  port?: number | null
  noUpdateCheck?: boolean
  noAutoUpdate?: boolean
  /** --auto-update: turns automatic patch updates back on. */
  autoUpdate?: boolean
  /** --updates: the level. */
  updates?: UpdateLevel
  /** --beta or --no-beta. */
  beta?: boolean
  /** --show-recall, --holdout and their opposites: only the switches a flag named. */
  display?: DisplayChange
  /** --embeddings: the embedding provider to save. */
  embeddings?: EmbeddingSettings
  /** Test seam for the update lock: its pid and liveness check, and the pid of the process that started this install. */
  lock?: UpdateLockDeps & { parentPid?: number }
  /** --path or --no-path: the answer to the PATH question, given up front. */
  path?: PathFlag
  /** On a terminal, show each numbered step above the progress bar. */
  verbose?: boolean
  /** The plan's extra listeners for this run: the progress bar and the install log. Default none, so the numbered lines are all there is. */
  planListeners?: readonly PlanListener[]
  /** The terminal run's bar and summary; absent on a plain run. */
  view?: FramedView
  /** How this run says a failure; default env.out, which is all a plain run has. */
  fail?: (line: string) => void
  /** Listeners for a plan that runs before the questions (the rename migration): the log, and no bar, since its lines are on screen. */
  earlyPlanListeners?: readonly PlanListener[]
}

export { noticeOf }

export interface DaemonSituation {
  health: Health
  loaded: boolean
  pid: number | null
  port: number
  /** The pre-rename LaunchAgent is loaded (and ours is not); the migration stops it. */
  legacyLoaded: boolean
  /**
   * Up, but not ours: neither our service nor the pre-rename LaunchAgent is
   * loaded. Never set where the service cannot be set up: every daemon there
   * was started by hand, and install only sends it settings.
   */
  foreign: boolean
}

/** Before the rename migration runs, daemon.json is still in the old data dir. */
function daemonInfoDir(env: InstallEnv): string {
  const legacy = installPaths(env).legacyDataDir
  return !existsSync(join(env.dataDir, DAEMON_INFO_FILE)) && existsSync(join(legacy, DAEMON_INFO_FILE)) ? legacy : env.dataDir
}

export async function daemonSituation(env: InstallEnv): Promise<DaemonSituation> {
  const info = readDaemonInfo(daemonInfoDir(env))
  const health = await checkHealth(env, info.port)
  const service = serviceOf(env)
  const loaded = service !== null && (await service.isRunning())
  const unavailable = service !== null && service.unavailableReason() !== null
  // The pre-rename agent's daemon is ours too: the migration stops it, so it is never a second writer.
  const legacyLoaded = !loaded && platformOf(env).os === 'macos' && existsSync(installPaths(env).legacyLaunchAgentPlist)
    && (await isAgentLoaded(env, legacyPrintArgv(env.uid)))
  return { health, loaded, legacyLoaded, pid: info.pid, port: info.port, foreign: health.up && !loaded && !legacyLoaded && !unavailable }
}

export function foreignDaemonMessage(situation: DaemonSituation): string[] {
  const pid = situation.pid !== null ? ` (pid ${situation.pid} from daemon.json)` : ''
  return [
    `a daemon not started by the LaunchAgent already answers on 127.0.0.1:${situation.port}${pid}; kinfold will not start a second one.`,
    `stop it yourself (${stopCommand(situation.pid, situation.port)}) and run install again,`,
    'or pass --takeover to have install wait while you stop it. kinfold never kills it.',
  ]
}

function mkdirIfMissing(path: string, mode: number): Action[] {
  return existsSync(path) ? [] : [{ kind: 'mkdir', path, mode }]
}

function dataDirActions(env: InstallEnv): Action[] {
  const paths = installPaths(env)
  const scan = dataDirAccessFor(env).plannedFixes(env.dataDir)
  for (const link of scan.symlinks) env.out(`data dir: symlink ${link} left alone`)
  const touchLog: Action[] = existsSync(paths.logFile) ? [] : [{ kind: 'touch', path: paths.logFile, mode: DATA_FILE_MODE }]
  return [
    ...mkdirIfMissing(env.dataDir, DATA_DIR_MODE),
    ...scan.changes.map((change): Action => ({ kind: 'chmod', dataDir: env.dataDir, change })),
    ...mkdirIfMissing(paths.logsDir, DATA_DIR_MODE),
    ...touchLog,
  ]
}

function credentialActions(env: InstallEnv, choices: readonly ObserverChoice[]): Action[] {
  const seen = new Map<string, string>()
  for (const choice of choices) for (const entered of [choice.credential, choice.fallbackCredential]) if (entered) seen.set(entered.ref, entered.value)
  if (seen.size === 0) return []
  // A credential was entered only after the observer step found a store, so one is here.
  const store: KeyStore | null = keyStoreOf(env)
  if (store === null) throw new ChoiceError(`no key store on ${env.platform}; credentials are not stored`)
  return [...seen].map(([ref, value]): Action => secretSetAction(store, ref, value))
}

function daemonCommandLine(env: InstallEnv): string {
  const entry = entryCommand(env.mode, 'daemon', env.dataDir)
  return [entry.command, ...entry.args].join(' ')
}

const serviceStep = (service: ServiceControl, step: ServiceStep): Action => ({ kind: 'service', step, description: service.describe(step) })

/** The line for a service install cannot set up here; the daemon is the user's to start. */
function manualStartLine(env: InstallEnv, label: string, reason: string, port: number): string {
  const portEnv = port === DEFAULT_PORT ? '' : `${envName('PORT')}=${port} `
  return `${label}: ${reason}; start the daemon yourself with: ${portEnv}${daemonCommandLine(env)}`
}

/** Why install sets no service up, or null when it does. */
function manualStartReason(service: ServiceControl | null): string | null {
  return service === null ? 'none on this platform' : service.unavailableReason()
}

/**
 * `restart`: a loaded daemon is reloaded even with an unchanged config, so it
 * reads a new HMAC master. An unchanged config plans no write, but a loaded
 * service is always checked: launchd reports a crashed job as loaded while
 * nothing answers, and running install again is how a user repairs that. When
 * the daemon is already down at plan time the plan restarts it first, because
 * a bare health wait would only report the failure. A service that cannot be
 * set up here gets no step at all: nothing would start the daemon, so a health
 * wait could only fail.
 */
export function serviceActions(env: InstallEnv, service: ServiceControl | null, situation: DaemonSituation, takeover: boolean, restart: boolean, port: number): Action[] {
  const reason = manualStartReason(service)
  if (service === null || reason !== null) {
    const label = service?.label ?? 'service'
    noticeOf(env)(manualStartLine(env, label, reason ?? '', port))
    // A daemon someone started by hand keeps the old key or library until they restart it.
    if (restart && situation.health.up) noticeOf(env)(`${label}: restart the daemon you started so it picks up the new key or library`)
    return []
  }
  const path = service.configPath()
  const content = service.configContent(port)
  const configChange = path === null || content === null ? null : describeTextChange(readTextOrNull(path), content)
  const sidecar = service.sidecar?.() ?? null
  const sidecarChange = sidecar === null ? null : describeTextChange(readTextOrNull(sidecar.path), sidecar.content)
  // The daemon reads the sidecar only at start, so a changed one restarts it like a changed config.
  const change = configChange ?? sidecarChange
  const file = path?.endsWith('.plist') === true ? 'plist' : 'config'
  if (change === null && situation.loaded && !restart) {
    if (situation.health.up) {
      env.out(`${service.label}: loaded with an unchanged ${file}; checking that the daemon answers`)
      return [{ kind: 'wait-health' }]
    }
    env.out(`${service.label}: loaded with an unchanged ${file} but the daemon is not answering; restarting it`)
    return [serviceStep(service, 'stop'), serviceStep(service, 'start'), { kind: 'wait-health' }]
  }
  const write: Action[] = [
    ...(path === null || content === null || configChange === null ? [] : [
      ...mkdirIfMissing(dirname(path), DIR_MODE),
      { kind: 'write', path, content, mode: FILE_MODE, summary: configChange, ...(service.configEncoding !== undefined ? { encoding: service.configEncoding } : {}) } as const,
    ]),
    ...(sidecar === null || sidecarChange === null ? [] : [{ kind: 'write', path: sidecar.path, content: sidecar.content, mode: FILE_MODE, summary: sidecarChange } as const]),
  ]
  const wait: Action[] = situation.foreign && takeover ? [{ kind: 'wait-takeover', pid: situation.pid, port: situation.port }] : []
  let load: Action[] = []
  if (!situation.loaded) load = [serviceStep(service, 'start')]
  else if (change !== null || restart) load = [serviceStep(service, 'stop'), serviceStep(service, 'start')]
  return [...write, ...wait, ...load, { kind: 'wait-health' }]
}

/**
 * Every chosen agent's wiring, in INSTALL_HOSTS order, each from its profile.
 * An entry or shim under the pre-rename name goes only after the kinfold one
 * is written, and only for the hosts being installed (the profiles plan that).
 * Reads host config files only, never the data dir or the Keychain.
 */
export async function agentWiringActions(env: InstallEnv, hosts: readonly InstallHost[], opencodeAssets?: EmbeddedAssets | null): Promise<Action[]> {
  return (await agentWiringPlan(env, hosts, opencodeAssets)).flatMap((agent) => agent.actions)
}

/** The same actions, kept apart by agent, so the progress bar can say whose wiring is being written. */
export async function agentWiringPlan(env: InstallEnv, hosts: readonly InstallHost[], opencodeAssets?: EmbeddedAssets | null): Promise<{ host: InstallHost; name: string; actions: Action[] }[]> {
  const chosen = builtProfiles().filter((profile) => hosts.includes(profile.id))
  // An agent that runs another chosen agent's hooks gets its MCP entry only, and loses hooks of its own from an earlier run.
  const overlap = overlapPlan(hosts, env)
  // OpenCode plans first: a plugin file that is not ours stops the install
  // before any other agent prints a plan line.
  const planOrder = [...chosen.filter((profile) => profile.id === 'opencode'), ...chosen.filter((profile) => profile.id !== 'opencode')]
  const planned = new Map<InstallHost, Action[]>()
  for (const profile of planOrder) {
    const note = overlap.notes[profile.id]
    if (note !== undefined) env.out(`${profile.id}: ${note}`)
    planned.set(profile.id, await overlapWiring(profile, overlap).install(env, { opencodeAssets }))
  }
  return chosen.map((profile) => ({ host: profile.id, name: profile.name, actions: planned.get(profile.id) ?? [] }))
}

function stateOf(env: InstallEnv, host: InstallHost): ReturnType<typeof overlapState> {
  return overlapState(env, profileOf(host))
}

/** Each host as found, and whether this install wires it: a host found but not chosen is skipped as not chosen. */
export function reportDetections(env: InstallEnv, detections: readonly HostDetection[], chosen: readonly InstallHost[]): void {
  const folded: string[] = []
  const leftOut: string[] = []
  for (const detection of detections) {
    if (detection.leftOut === true && !chosen.includes(detection.host)) {
      leftOut.push(detection.host)
      continue
    }
    // An absent agent whose hooks are still in place keeps its line, as in status.
    const kept = chosen.includes(detection.host) || hasWiring(stateOf(env, detection.host))
    if (isFoldedAbsent(detection, kept)) {
      folded.push(detection.host)
      continue
    }
    const version = detection.version !== null ? ` ${detection.version}` : ''
    const wired = chosen.includes(detection.host)
    const note = wired || !detection.selected ? detection.note : 'not chosen'
    env.out(`host ${detection.host}${version}: ${wired ? 'install' : 'skip'} (${note})`)
  }
  if (folded.length > 0) env.out(`not found: ${folded.join(', ')}`)
  if (leftOut.length > 0) env.out(`left out by --hosts: ${leftOut.join(', ')}`)
}

export interface Prepared {
  /** The hosts to wire; every other host wired now is unwired. */
  hosts: readonly InstallHost[]
  /** Found hosts among them, for the host_version record. */
  detections: readonly HostDetection[]
  situation: DaemonSituation
  /** The store install chose for env.dataDir; 'chosen' plans the key-store.json write. Absent: nothing is recorded. */
  keyStore?: InstallKeyStore
}

/** An old daemon's rows carry no schedule, which reads as Default. */
export function sameSettings(row: ObserverSettingsRow | undefined, input: ObserverSettingsInput): boolean {
  return row !== undefined
    && row.provider === input.provider
    && row.model === input.model
    && row.credentialRef === input.credentialRef
    && row.enabled === input.enabled
    && (row.schedule ?? 'default') === (input.schedule ?? 'default')
    && (row.endpoint ?? null) === (input.endpoint ?? null)
    && sameFallback(row.fallback, input.fallback)
}

const hasNewCredential = ({ credential, fallbackCredential }: ObserverChoice): boolean => Boolean(credential ?? fallbackCredential)

/** A saved choice put in another mode (Default, Save or Off) or given another fallback than the row it was read from. */
function savedChoiceChanged(input: ObserverSettingsInput, saved: ObserverSettingsInput | undefined): boolean {
  return saved !== undefined && (observerMode(input) !== observerMode(saved) || !sameFallback(saved.fallback, input.fallback))
}

/**
 * The settings PUTs this plan needs. A running daemon that already holds the
 * same row needs none, so a reinstall changes no settings. A failed safety row
 * still gets a PUT: saving the row is what clears it in the daemon. A probe
 * failure lives in the daemon's memory and only a successful probe clears it,
 * so the PUT does not clear it; it is planned anyway so a reinstall does not
 * hide the failure. With the daemon unreadable, a saved choice gets a PUT only
 * when memory.db holds a failed safety row for its provider or its fallback's
 * (`stored`, read with the saved rows): that PUT is what clears the row. Any other saved choice
 * gets none, since its row came from memory.db itself, so the PUT could only
 * repeat it or, from a read that missed newer rows, put an older one back;
 * the exception is a saved choice whose mode or fallback was just changed (`observers`,
 * the saved rows), since that change is the person's own. A key or token entered
 * in this run gets a PUT too: the save ends its provider's wait.
 */
export async function settingsActions(env: InstallEnv, choices: readonly ObserverChoice[], stored: Pick<SetupState, 'failedProviders'> & Partial<Pick<SetupState, 'observers'>>): Promise<Action[]> {
  const hub = centralHubName(env)
  if (hub !== null) {
    // The observer runs on the hub with the hub's settings; this device's daemon would refuse the change.
    if (choices.length > 0) noticeOf(env)(`observer settings: kept on the hub (${hub}); this device uses central memory`)
    return []
  }
  const read = await getObserverSettings(env)
  if (!read.ok) {
    const failedInStore = new Set(stored.failedProviders)
    return choices
      .filter((choice) => choice.origin !== 'saved' || hasNewCredential(choice) || providersOf(choice.input).some((provider) => failedInStore.has(provider)) || savedChoiceChanged(choice.input, stored.observers?.get(choice.input.host as InstallHost)))
      .map((choice): Action => ({ kind: 'settings-put', input: choice.input }))
  }
  const rows = new Map(read.view.rows.map((row) => [row.host, row]))
  const failed = new Set<string>(read.view.safety.filter((row) => row.status === 'failed').map((row) => row.provider))
  for (const probe of read.view.probe) failed.add(probe.provider)
  return choices.flatMap((choice) => {
    if (!hasNewCredential(choice) && sameSettings(rows.get(choice.input.host), choice.input) && !providersOf(choice.input).some((provider) => failed.has(provider))) return []
    return [{ kind: 'settings-put', input: choice.input } as const]
  })
}

export const SETTINGS_NOT_SENT_LINE = 'observer settings: not sent, since no daemon is running; run kinfold install again once it runs'

/** Where the user starts the daemon, settings go only to one that answered while the plan was built. */
async function plannedSettingsActions(env: InstallEnv, choices: readonly ObserverChoice[], stored: Pick<SetupState, 'failedProviders' | 'observers'>, noDaemon: boolean): Promise<Action[]> {
  if (!noDaemon) return settingsActions(env, choices, stored)
  noticeOf(env)(SETTINGS_NOT_SENT_LINE)
  return []
}

export const DISPLAY_NOT_SENT_LINE = 'recall line and impact test: not sent, since no daemon is running; run kinfold install again once it runs'

/** The display switches a flag named, sent once the daemon answers; a run that named none plans nothing, so both stay as they are. */
export function displayActions(env: InstallEnv, change: DisplayChange, noDaemon: boolean): Action[] {
  if (change.showRecall === undefined && change.holdout === undefined) return []
  if (!noDaemon) return [{ kind: 'display-put', change }]
  noticeOf(env)(DISPLAY_NOT_SENT_LINE)
  return []
}

/** The hub's name when this data folder is a central device: its observer and embeddings are the hub's. */
function centralHubName(env: InstallEnv): string | null {
  const mode = centralModeOf(env.dataDir)
  return mode?.role === 'device' ? mode.hubName : null
}

export const EMBEDDINGS_NOT_SENT_LINE = 'embedding choice: not sent, since no daemon is running; run kinfold install again once it runs'

/** The embedding provider the flag or the question chose, sent once the daemon answers. */
export function embeddingActions(env: InstallEnv, answers: SetupAnswers, noDaemon: boolean): Action[] {
  if (answers.embeddings === undefined) return []
  const hub = centralHubName(env)
  if (hub !== null) {
    noticeOf(env)(`embedding choice: kept on the hub (${hub}); this device uses central memory`)
    return []
  }
  if (!noDaemon) return [{ kind: 'embedding-put', settings: answers.embeddings }]
  noticeOf(env)(EMBEDDINGS_NOT_SENT_LINE)
  return []
}

/** The switches to send: the ones a flag named, and the impact test when the wizard's answer differs from what is saved. */
function displayChange(env: InstallEnv, options: InstallOptions, answers: SetupAnswers): DisplayChange {
  const flagged = options.display ?? {}
  if (answers.holdout === undefined || answers.holdout === readDisplayFile(env.dataDir).holdout) return flagged
  return { ...flagged, holdout: answers.holdout }
}

export interface InstallPlan {
  actions: Action[]
  /** A progress-bar label for each action, by index. */
  labels: string[]
  /** The plan stops the loaded service to replace the running program. */
  stopsService: boolean
  /** What the PATH step planned and will say when it is done. */
  /** Keychain items move to the locked form, so agent sessions open now need a restart. */
  movesKeychain: boolean
  path: PathPlan
}

/** install.json, written only when what it holds would change; the first install's time is kept. */
interface RecordFacts {
  /** The hash the program in <dataDir>/bin will have; null when this run is not the program there. */
  programSha256: string | null
  movesKeychain: boolean
}

/** What <dataDir>/bin will hold once the plan ran, when that is the running program: copied by this plan, or in place already. */
async function plannedProgramHash(env: InstallEnv, actions: readonly Action[], check: ProgramCheck | null): Promise<string | null> {
  if (env.mode.kind !== 'program' || check === null) return null
  if (actions.some((action) => action.kind === 'install-program')) return check.sourceHash
  return existsSync(env.mode.binPath) && (await fileSha256(env.mode.binPath)) === check.sourceHash ? check.sourceHash : null
}

function recordActions(env: InstallEnv, state: SetupState, answers: SetupAnswers, saved: InstallRecord | null, path: PathPlan, facts: RecordFacts): Action[] {
  // A choice made in this run is stamped now; one only carried over keeps its old stamp, so a dashboard switch
  // flipped while this install ran is the newer one and survives the write.
  const chosenAt = answers.autoUpdate !== state.autoUpdate || answers.updateCheck !== state.updateCheck || answers.beta !== state.beta ? env.now() : saved?.autoUpdateAt
  const movedAt = facts.movesKeychain ? env.now() : saved?.keychainMovedAt
  const record: InstallRecord = {
    channel: state.channel,
    updateCheck: answers.updateCheck,
    autoUpdate: answers.autoUpdate,
    autoUpdateIntro: state.autoUpdateIntro,
    ...(answers.beta ? { beta: true as const } : {}),
    agentHomes: agentHomesOf(env),
    ...(chosenAt !== undefined ? { autoUpdateAt: chosenAt } : {}),
    firstInstalledAt: state.firstInstalledAt ?? env.now(),
    ...path.record,
    ...(movedAt !== undefined ? { keychainMovedAt: movedAt } : {}),
  }
  const pathOf = (from: InstallRecord): string => JSON.stringify([from.pathSetup ?? null, from.pathLink ?? null, from.pathFiles ?? []])
  const same = saved !== null && saved.channel === record.channel && saved.updateCheck === record.updateCheck && saved.autoUpdate === record.autoUpdate
    && (saved.beta === true) === (record.beta === true) && saved.firstInstalledAt === record.firstInstalledAt && JSON.stringify(saved.agentHomes) === JSON.stringify(record.agentHomes) && pathOf(saved) === pathOf(record)
    && saved.keychainMovedAt === record.keychainMovedAt && (facts.programSha256 === null || saved.programSha256 === facts.programSha256)
  return same ? [] : [installRecordAction(env.dataDir, record)]
}

/**
 * The plan for one answer set. A host wired now but not among the answers is
 * unwired after every kept host is wired, so no step leaves a kept agent
 * without memory. install.json goes last: it records an install that ran.
 */
export async function buildPlan(
  env: InstallEnv,
  prepared: Prepared,
  answers: SetupAnswers,
  state: SetupState,
  options: InstallOptions,
  check: ProgramCheck | null,
): Promise<InstallPlan> {
  const { hosts, detections, situation } = prepared
  const choices = answers.observers
  const dropped = state.wiredHosts.filter((host) => !hosts.includes(host))
  const locks = keychainLockActions(env, keychainAccounts([...state.observers.values(), ...choices.map((choice) => choice.input)].flatMap((input) => [input.credentialRef, input.fallback?.credentialRef ?? null])))
  const hmac = hmacMigrationActions(env)
  const sqlite3mc = sqlite3mcInstallActions(env)
  const vec0 = vec0InstallActions(env, situation.health)
  const program = await programInstallActions(env, {
    source: options.programSource ?? process.execPath,
    dryRun: options.dryRun,
    version: options.releaseVersion,
    check: check ?? undefined,
  })
  const service = serviceOf(env)
  const manual = manualStartReason(service) !== null
  // The running service starts the program being replaced, so it stops before
  // the copy and the service step below starts it again from the new file.
  const stopped = program.actions.length > 0 && service !== null && !manual && situation.loaded
  const plannedSituation = stopped ? { ...situation, loaded: false } : situation
  const saved = readInstallRecord(env.dataDir)
  // With no terminal nothing was asked, exactly as under --yes, so the same rule holds: a record from before the PATH step gets nothing added.
  const recordUnreadable = saved === null && existsSync(join(env.dataDir, INSTALL_RECORD_FILE))
  const path = planPathSetup(env, saved, { answer: answers.path ?? null, yes: options.yes || env.terminal === null, flag: options.path ?? null, recordUnreadable })
  // Each part with the bar's words for it; null leaves every action its own short label.
  const parts: [string | null, Action[]][] = [
    [null, dataDirActions(env)],
    // Before any key is written, so every later process opens the store that holds them.
    [null, prepared.keyStore === undefined ? [] : keyStoreRecordActions(env, prepared.keyStore, options.keyStoreModules)],
    // Before any other key step, so an item a cut-short run left half-moved is finished first.
    [null, locks],
    [null, hmac.actions],
    [null, sqlite3mc.actions],
    [null, setupDbKeyActions(env, answers.encryption)],
    [null, vec0.actions],
    [null, stopped && service !== null ? [serviceStep(service, 'stop')] : []],
    [null, program.actions],
    // After the program is in place, since the link points at it; before install.json, which records what was written.
    ['setting up the kinfold command', path.actions],
    ['recording agent versions', hostVersionActions(env, detections)],
    [null, credentialActions(env, choices)],
    ...(await agentWiringPlan(env, hosts, options.opencodeAssets)).map((agent): [string, Action[]] => [`wiring ${agent.name}`, agent.actions]),
    ...dropped.map((host): [string, Action[]] => [`unwiring ${profileOf(host).name}`, hostUnwireActions(env, host)]),
    [null, serviceActions(env, service, plannedSituation, options.takeover, hmac.restartDaemon || sqlite3mc.restartDaemon || vec0.restartDaemon, answers.port)],
    [null, await plannedSettingsActions(env, choices, state, manual && !situation.health.up)],
    [null, displayActions(env, displayChange(env, options, answers), manual && !situation.health.up)],
    [null, embeddingActions(env, answers, manual && !situation.health.up)],
    [null, hmac.cleanup],
    [null, recordActions(env, state, answers, saved, path, { programSha256: await plannedProgramHash(env, program.actions, check), movesKeychain: locks.length > 0 })],
  ]
  return {
    actions: parts.flatMap(([, actions]) => actions),
    labels: parts.flatMap(([label, actions]) => actions.map((action) => label ?? shortLabel(action))),
    stopsService: stopped,
    movesKeychain: locks.length > 0,
    path,
  }
}

function agentState(env: InstallEnv, situation: DaemonSituation): string {
  const service = serviceOf(env)
  const label = service?.label ?? 'service'
  const reason = manualStartReason(service)
  if (reason !== null) return `${label}: ${reason}`
  if (situation.loaded) return `${label} loaded`
  if (situation.legacyLoaded) return `LaunchAgent ${LEGACY_LAUNCH_AGENT_LABEL} (the old name) loaded; the migration stops it`
  return `${label} not loaded`
}

/**
 * Prints each SAM_* variable the installer itself was started with (names
 * only), and refuses when SAM_DATA_DIR points at the old data dir: the data
 * dir would then be the old one, the move would be skipped, and the new
 * LaunchAgent would keep the old path. Returns the refusal, or null.
 */
function legacyEnvProblem(env: InstallEnv): string | null {
  const vars = env.envVars ?? {}
  for (const line of deprecationLines(vars)) env.out(line)
  const current = vars[envName('DATA_DIR')]
  if (current !== undefined && current !== '') return null
  const legacy = installPaths(env).legacyDataDir
  if (resolve(env.dataDir) !== resolve(legacy)) return null
  const name = readEnv(vars, 'DATA_DIR') !== undefined ? legacyName('DATA_DIR') : 'the data dir'
  return `${name} points at ${legacy}, so the move to the Kinfold data dir would be skipped; unset ${legacyName('DATA_DIR')} and rerun. Nothing was changed`
}

async function prepare(env: InstallEnv, options: InstallOptions): Promise<DaemonSituation | number> {
  for (const line of duplicateWarning(findDuplicateWiring(env.cwd, [installPaths(env).claudeSettings]))) noticeOf(env)(line)
  const situation = await daemonSituation(env)
  env.out(`daemon: ${situation.health.up ? `answers on port ${situation.port}` : 'not running'}; ${agentState(env, situation)}`)
  if (situation.foreign && !options.takeover && !options.dryRun) {
    for (const line of foreignDaemonMessage(situation)) noticeOf(env)(line)
    return EXIT_BLOCKED
  }
  return situation
}

/**
 * The rename migration runs as its own plan before the install plan is built,
 * so every later step plans against the moved data dir and the kinfold
 * Keychain entries (planned before, the HMAC step would mint a new master
 * over the copied one). A dry run therefore lists it, the program copy and the
 * agent wiring (which reads host config files only), then stops.
 * Returns the situation to plan with, or null when a dry run stopped here.
 */
async function migrate(env: InstallEnv, situation: DaemonSituation, options: InstallOptions, check: ProgramCheck | null): Promise<{ situation: DaemonSituation; migrated: boolean } | null> {
  const actions = renameMigrationActions(env, { takeover: options.takeover })
  if (actions.length === 0) return { situation, migrated: false }
  env.out('migration: an install under the old name Shared Agent Memory was found; it moves to the Kinfold names first')
  await runPlan(env, actions, options.dryRun, (index) => migrationFailureNote(actions, index), { listeners: [linesListener(env.out), ...(options.earlyPlanListeners ?? [])] })
  if (options.dryRun) {
    // The program copy and the wiring read the running program and host config
    // files only, which the migration leaves alone, so this part is exact now.
    const program = await programInstallActions(env, {
      source: options.programSource ?? process.execPath,
      dryRun: true,
      version: options.releaseVersion,
      check: check ?? undefined,
    })
    env.out(program.actions.length > 0
      ? 'then, among the install steps, the program copy and the agent wiring (old entries go only after the kinfold ones are written):'
      : 'then, among the install steps, the agent wiring (old entries go only after the kinfold ones are written):')
    const hosts = selectedHosts(await detectHosts(env, options.hosts))
    await runPlan(env, [...program.actions, ...(await agentWiringActions(env, hosts, options.opencodeAssets))], true)
    env.out(`the other install steps are planned once the migration has run, against ${env.dataDir}; run kinfold install --dry-run again then to see them`)
    return null
  }
  env.out('migration: done')
  return { situation: await daemonSituation(env), migrated: true }
}

/**
 * A failed step after the plan stopped the LaunchAgent must not leave every
 * host without memory: start the service again from whichever program is in
 * place. A service that is still loaded is running and is left alone. Health,
 * not the bootstrap exit code, decides whether the service came back.
 */
export async function restartService(env: InstallEnv): Promise<void> {
  let started = false
  let startError: unknown = null
  const service = managedServiceOf(env)
  try {
    if (service !== null && !(await service.isRunning())) {
      await service.start()
      started = true
    }
  } catch (error: unknown) {
    startError = error
  }
  const result = await waitForStart(env, service)
  if (result.ok) {
    if (started) noticeOf(env)('the daemon was started again from the program in place')
    return
  }
  const reason = startError === null ? '' : ` (${errorMessage(startError)})`
  const logFile = installPaths(env).logFile
  if (result.reason === 'not-running') noticeOf(env)(`the ${service?.label ?? 'service'} is not running after restarting${reason}, so nothing will answer /health; see ${logFile}`)
  else noticeOf(env)(`the daemon did not answer /health after restarting${reason}; it may still be opening a large store. Run kinfold status in a minute; see ${logFile}`)
}

function setupFlags(options: InstallOptions, envVars: Readonly<Record<string, string | undefined>> = {}): SetupFlags {
  return {
    dataDir: options.dataDirFlag ?? null,
    hosts: options.hosts === null ? null : [...options.hosts],
    observers: options.flags,
    noEncrypt: options.noEncrypt ?? false,
    port: options.port ?? null,
    // Saved like the flag, for the same reason as the variable below.
    noUpdateCheck: (options.noUpdateCheck ?? false) || readEnv(envVars, 'NO_UPDATE_CHECK') === '1',
    // The variable is saved like the flag: the daemon runs under the service and never sees this shell's environment.
    noAutoUpdate: (options.noAutoUpdate ?? false) || readEnv(envVars, 'NO_AUTO_UPDATE') === '1',
    autoUpdate: options.autoUpdate ?? false,
    ...(options.updates !== undefined ? { updates: options.updates } : {}),
    // A prerelease was installed on purpose, so the releases after it are asked for too. --no-beta keeps the channel off once a final release runs; a running prerelease reads it anyway (betaChannelOn).
    ...(options.beta !== undefined ? { beta: options.beta } : isPrerelease(options.releaseVersion ?? VERSION) ? { beta: true } : {}),
    yes: options.yes,
    path: options.path ?? null,
    ...(options.display?.holdout !== undefined ? { holdout: options.display.holdout } : {}),
    ...(options.embeddings !== undefined ? { embeddings: options.embeddings } : {}),
  }
}

/**
 * With a terminal, a key is typed through the same prompts as the questions
 * around it, so two readers never take turns on stdin and the typed key is
 * masked like any other secret.
 */
function withPromptSecrets(env: InstallEnv, prompts: Prompts | null): InstallEnv {
  if (prompts === null) return env
  return { ...env, io: { ...env.io, askSecret: (question) => prompts.password(question) } }
}

/** The folder the run ends on, with the store chosen for that folder, so its record lands there. */
interface InstallTarget extends FolderTarget {
  keyStore: InstallKeyStore
}

/** env with the store chosen for its own dataDir, and that choice. */
function withChosenStore(env: InstallEnv, options: InstallOptions): { env: InstallEnv; keyStore: InstallKeyStore } {
  const keyStore = chooseInstallKeyStore(env, options.keyStoreModules)
  return { env: { ...env, keyStore: keyStore.store, keyStoreRefusals: refusalLines(keyStore) }, keyStore }
}

async function folderTarget(env: InstallEnv, dataDir: string, options: InstallOptions): Promise<InstallTarget> {
  // The store chosen for the first folder is dropped: the new folder's own record, or a fresh choice, decides.
  const { keyStore: _dropped, keyStoreRefusals: _droppedRefusals, ...base } = envForDataDir(env, dataDir)
  const chosen = withChosenStore(base, options)
  return { env: chosen.env, state: await readSetupState(chosen.env), keyStore: chosen.keyStore }
}

/**
 * An install, an uninstall and an update all stop the service and replace or
 * remove the program, so only one of them runs at a time. The install an
 * update starts is its child and works under the update's own lock. A dry run
 * changes nothing and takes none. A first install makes its data folder here,
 * owner-only as the plan would make it, so the lock has a place to live. It is
 * taken as the plan starts to run and not before, so a run that stops at a
 * check leaves the data folder exactly as it found it.
 */
export function takeInstallLock(env: InstallEnv, options: Pick<InstallOptions, 'dryRun' | 'lock'>, command: 'install' | 'uninstall' = 'install'): { release(): void } | 'blocked' {
  const none = { release: (): void => undefined }
  if (options.dryRun) return none
  if (!existsSync(env.dataDir)) {
    // Nothing to lock against for an uninstall of a folder that is not there.
    if (command === 'uninstall') return none
    mkdirSync(env.dataDir, { recursive: true, mode: DATA_DIR_MODE })
  }
  const holder = updateLockHolder(env.dataDir, options.lock?.alive)
  if (holder !== null && holder === (options.lock?.parentPid ?? process.ppid)) return none
  const lock = holder === null ? acquireUpdateLock(env.dataDir, options.lock) : null
  if (lock !== null) return lock
  const running = holder ?? updateLockHolder(env.dataDir, options.lock?.alive)
  noticeOf(env)(`${command}: an update is running${running === null ? '' : ` (pid ${running})`}; run ${command} again when it has finished. Nothing was changed.`)
  return 'blocked'
}

/**
 * A Ctrl-C or a closed stdin during the questions is said once and thrown on
 * as PromptCancelled, so the caller exits 130; nothing has been written by
 * then (only the rename migration of an install under the old name runs
 * before the questions).
 *
 * The run as its renderer shows it. On a terminal without --yes it is framed:
 * an intro, the questions, one progress bar, a summary. Everywhere else it is
 * the plain lines it always was. Either way every line also reaches
 * logs/install.log.
 */
export async function install(base: InstallEnv, given: InstallOptions): Promise<number> {
  const ui = await uiFor(base, { yes: given.yes })
  const session = openSession(base, ui, 'install', { dryRun: given.dryRun, verbose: given.verbose ?? false })
  const env = session.env
  const options: InstallOptions = { ...given, planListeners: session.planListeners, earlyPlanListeners: session.logListeners, fail: session.fail, ...(session.view !== null ? { view: session.view } : {}) }
  let migrated = false
  ui.output.intro(`Kinfold ${options.releaseVersion ?? VERSION} setup`)
  try {
    if (platformOf(env).wsl) {
      const code = await wslInstall(env, options)
      if (code !== null) return closeRun(session, code)
    }
    const envProblem = legacyEnvProblem(env)
    if (envProblem !== null) {
      session.fail(`install failed: ${envProblem}`)
      return EXIT_FAILED
    }
    // What the daemon is doing right now is for the log; the screen starts at the questions.
    session.hideLines()
    const situation = await prepare(env, options)
    if (typeof situation === 'number') return closeRun(session, situation)
    // A release build is checked before the migration or any plan can change the
    // machine, so a bad or unreachable SHA256SUMS stops with nothing changed.
    const check = await checkProgram(env, {
      source: options.programSource ?? process.execPath,
      dryRun: options.dryRun,
      version: options.releaseVersion,
    })
    session.showLines()
    const moved = await migrate(env, situation, options, check)
    if (moved === null) {
      if (!situation.foreign || options.takeover) return closeRun(session, EXIT_OK)
      for (const line of foreignDaemonMessage(situation)) noticeOf(env)(line)
      env.out('a real install would stop here, before step 1.')
      return closeRun(session, EXIT_BLOCKED)
    }
    migrated = moved.migrated
    // One store for the whole run, picked before the questions so every step reads and writes the same one.
    const chosen = withChosenStore(withPromptSecrets(env, ui.prompts), options)
    const asking = chosen.env
    const state = await readSetupState(asking, { migrated })
    let target: InstallTarget = { env: asking, state, keyStore: chosen.keyStore }
    const answers = await runWizard(asking, ui.prompts, state, setupFlags(options, env.envVars), options, async (dataDir) => (target = await folderTarget(asking, dataDir, options)))
    session.target(target.env.dataDir)
    const planned = target.env === asking ? moved.situation : await daemonSituation(target.env)
    // From here the bar draws; what each step says goes to the log.
    session.hideLines()
    return closeRun(session, await applySetup(target.env, target.state, answers, options, { check, situation: planned, keyStore: target.keyStore }))
  } catch (error: unknown) {
    if (error instanceof PromptCancelled) {
      session.cancel(`install cancelled; ${migrated ? 'only the move to the Kinfold names had run' : 'nothing was changed'}`)
      throw error
    }
    session.fail(`install failed: ${error instanceof ChoiceError ? error.message : errorMessage(error)}`)
    return EXIT_FAILED
  } finally {
    session.flush()
  }
}

/** Ends a terminal run that has not ended itself: a dry run, a WSL hand-off, or a stop that already said why. */
function closeRun(session: ReturnType<typeof openSession>, code: number): number {
  if (code === EXIT_OK) session.view?.finish('', [], session.dryRun ? 'Dry run: nothing was changed.' : 'Done.')
  else session.view?.fail('install did not finish')
  return code
}
