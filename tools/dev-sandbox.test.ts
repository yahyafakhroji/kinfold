// Holds the dev sandbox (docker/dev/) to its isolation rules: the checkout is
// the only host path it mounts, it publishes only 47811 and 47812 on the
// Mac's loopback, and it never gets host networking, privileges or the Docker
// socket. The sandbox exists so development never reaches the real Kinfold.

import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = join(import.meta.dir, '..')
const SANDBOX_DIR = join(ROOT, 'docker', 'dev')
const COMPOSE_PATH = join(SANDBOX_DIR, 'compose.yaml')
const SCRIPT = join(SANDBOX_DIR, 'sandbox.sh')

interface Mount {
  type: string
  source: string
  target: string
}

type Service = Record<string, unknown> & { volumes?: unknown[], ports?: unknown[] }

function composeText(): string {
  return readFileSync(COMPOSE_PATH, 'utf8')
}

function services(): Record<string, Service> {
  const parsed = Bun.YAML.parse(composeText()) as { services?: Record<string, Service> }
  return parsed.services ?? {}
}

/** Short `src:dst[:mode]` and long `{ type, source, target }` forms, as one shape. */
function mountsOf(service: Service): Mount[] {
  return (service.volumes ?? []).map((entry): Mount => {
    if (typeof entry === 'string') {
      const [source = '', target = ''] = entry.split(':')
      const bind = source.startsWith('.') || source.startsWith('/') || source.startsWith('~') || source.startsWith('$')
      return { type: bind ? 'bind' : 'volume', source, target }
    }
    const long = entry as Record<string, unknown>
    return { type: String(long.type ?? 'volume'), source: String(long.source ?? ''), target: String(long.target ?? '') }
  })
}

describe('dev sandbox compose file', () => {
  test('the only bind mount is the checkout at /work', () => {
    const binds = Object.values(services()).flatMap(mountsOf).filter((mount) => mount.type === 'bind')
    expect(binds.length).toBe(1)
    for (const bind of binds) {
      expect(bind.target).toBe('/work')
      expect(resolve(SANDBOX_DIR, bind.source)).toBe(resolve(ROOT))
    }
  })

  test('the named volumes cover home, node_modules and .cache', () => {
    const named = Object.fromEntries(Object.values(services()).flatMap(mountsOf).filter((mount) => mount.type === 'volume').map((mount) => [mount.target, mount.source]))
    expect(named).toEqual({
      '/home/kinfold': 'kinfold-sandbox-home',
      '/work/node_modules': 'kinfold-sandbox-node-modules',
      '/work/.cache': 'kinfold-sandbox-cache',
    })
  })

  test('ports are published on loopback 47811 and 47812 only', () => {
    const ports = Object.values(services()).flatMap((service) => service.ports ?? [])
    expect(ports).toEqual(['127.0.0.1:47811:47811', '127.0.0.1:47812:47812'])
  })

  test('no host network, no privileges, no docker socket', () => {
    for (const service of Object.values(services())) {
      expect(service.network_mode).toBeUndefined()
      expect(service.privileged).toBeUndefined()
      expect(service.pid).toBeUndefined()
      expect(service.cap_add).toBeUndefined()
    }
    expect(composeText()).not.toContain('docker.sock')
  })
})

// On Windows `bash` can resolve to WSL's launcher, which sees none of these
// Windows paths; the sandbox is a Mac and Linux tool.
const shellTest = process.platform === 'win32' ? test.skip : test

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const GOOD_MOUNTS = 'bind::/work volume:kinfold-sandbox-home:/home/kinfold volume:kinfold-sandbox-node-modules:/work/node_modules volume:kinfold-sandbox-cache:/work/.cache '

interface Run {
  code: number
  out: string
  calls: string[]
  root: string
}

/** Runs sandbox.sh with a stand-in `docker` that records each call, one per line. */
function run(args: string[], options: { stdin?: string, tty?: boolean, mounts?: string, files?: Record<string, string> } = {}): Run {
  const root = mkdtempSync(join(tmpdir(), 'kinfold-sandbox-test-'))
  roots.push(root)
  const bin = join(root, 'bin')
  const files = join(root, 'files')
  const log = join(root, 'calls.log')
  mkdirSync(bin)
  mkdirSync(files)
  writeFileSync(log, '')
  for (const [name, body] of Object.entries(options.files ?? {})) writeFileSync(join(files, name), body)
  // `inspect` answers with the container's mounts; `exec ... stat` with the size of the file of that name in files/.
  writeFileSync(join(bin, 'docker'), `#!/usr/bin/env bash
echo "docker $*" >> "${log}"
case "$1" in
  inspect) printf '%s\\n' "$FAKE_DOCKER_MOUNTS" ;;
  exec)
    for last; do :; done
    case " $* " in *" stat "*) wc -c < "${files}/$(basename "$last")" | tr -d ' ' ;; *" pgrep "*) exit 1 ;; esac ;;
esac
exit 0
`)
  chmodSync(join(bin, 'docker'), 0o755)
  // `up` waits for /health; the stand-in answers at once.
  writeFileSync(join(bin, 'curl'), `#!/usr/bin/env bash\necho "curl $*" >> "${log}"\nexit 0\n`)
  chmodSync(join(bin, 'curl'), 0o755)
  const result = Bun.spawnSync(['bash', SCRIPT, ...args.map((arg) => arg.replaceAll('$FILES', files))], {
    stdin: options.stdin === undefined ? 'ignore' : Buffer.from(options.stdin),
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      FAKE_DOCKER_MOUNTS: options.mounts ?? GOOD_MOUNTS,
      ...(options.tty === true ? { KINFOLD_SANDBOX_ASSUME_TTY: '1' } : {}),
    },
  })
  const out = `${result.stdout.toString()}${result.stderr.toString()}`
  const calls = readFileSync(log, 'utf8').split('\n').filter((line) => line !== '')
  return { code: result.exitCode ?? -1, out, calls, root }
}

describe('sandbox.sh', () => {
  shellTest('kinfold passes its arguments to the CLI inside the container', () => {
    const { code, calls } = run(['kinfold', 'status', '--plain'])
    expect(code).toBe(0)
    const exec = calls.filter((call) => call.startsWith('docker exec '))
    expect(exec.length).toBe(1)
    expect(exec[0]!.split(' ').slice(-5)).toEqual(['kinfold-sandbox', 'bun', '/work/src/controllers/cli/kinfold.ts', 'status', '--plain'])
  })

  shellTest('kinfold-offline holds the daemon, runs the CLI with it stopped, then lets it start again', () => {
    const { code, calls } = run(['kinfold-offline', 'status'])
    expect(code).toBe(0)
    const at = (text: string): number => calls.findIndex((call) => call.includes(text))
    const hold = at('touch /tmp/kinfold-daemon-hold')
    const stop = at('pkill -TERM -f src/controllers/daemon/main.ts')
    const cli = at('bun /work/src/controllers/cli/kinfold.ts status')
    const release = at('rm -f /tmp/kinfold-daemon-hold')
    const health = calls.map((call) => call.startsWith('curl ')).lastIndexOf(true)
    expect([hold, stop, cli, release, health].every((index) => index >= 0)).toBe(true)
    expect(hold < stop && stop < cli && cli < release && release < health).toBe(true)
  })

  shellTest('kinfold refuses when the container home is not the sandbox volume', () => {
    const { code, out, calls } = run(['kinfold', 'status'], { mounts: 'bind::/work bind::/home/kinfold ' })
    expect(code).not.toBe(0)
    expect(out).toContain('refusing')
    expect(calls.some((call) => call.startsWith('docker exec '))).toBe(false)
  })

  shellTest('reset removes only the sandbox home volume, and asks first', () => {
    for (const result of [run(['reset'], { stdin: 'yes\n', tty: true }), run(['reset', '--yes'])]) {
      expect(result.code).toBe(0)
      const removals = result.calls.filter((call) => call.includes('volume rm'))
      expect(removals).toEqual(['docker volume rm kinfold-sandbox-home'])
    }
    const declined = run(['reset'], { stdin: 'no\n', tty: true })
    expect(declined.code).not.toBe(0)
    expect(declined.calls.some((call) => call.includes('volume rm'))).toBe(false)
    const noTerminal = run(['reset'], { stdin: 'yes\n' })
    expect(noTerminal.code).not.toBe(0)
    expect(noTerminal.calls.some((call) => call.includes('volume rm'))).toBe(false)
  })

  shellTest('import-file copies the file and its wal and shm read-only', () => {
    const { code, calls, out } = run(['import-file', '$FILES/a.db'], { files: { 'a.db': 'main', 'a.db-wal': 'wal bytes' } })
    expect(code).toBe(0)
    const copies = calls.filter((call) => call.startsWith('docker cp '))
    expect(copies.length).toBe(2)
    expect(copies[0]).toEndWith('/a.db kinfold-sandbox:/imports/a.db')
    expect(copies[1]).toEndWith('/a.db-wal kinfold-sandbox:/imports/a.db-wal')
    const chmod = calls.findIndex((call) => call.includes('chmod 0444 /imports/a.db /imports/a.db-wal'))
    expect(chmod).toBeGreaterThan(calls.indexOf(copies[1]!))
    expect(out).toContain('/imports/a.db: 4 bytes')
    expect(out).toContain('/imports/a.db-wal: 9 bytes')
  })

  // A named volume is filled from the image only while it is empty, so a rebuilt image alone
  // would leave the dependencies and the model of the first build in place.
  shellTest('up brings node_modules and the model in their volumes up to date', () => {
    const { code, calls } = run(['up'])
    expect(code).toBe(0)
    const exec = calls.filter((call) => call.startsWith('docker exec '))
    expect(exec).toContain('docker exec kinfold-sandbox bun install --frozen-lockfile')
    expect(exec).toContain('docker exec kinfold-sandbox bun tools/fetch-model.ts')
  })

  shellTest('an unknown subcommand exits 2 with usage', () => {
    const { code, out, calls } = run(['frobnicate'])
    expect(code).toBe(2)
    expect(out).toContain('usage: bun run sandbox')
    expect(calls).toEqual([])
  })
})
