// Holds the dev sandbox (docker/dev/) to its isolation rules: the checkout is
// the only host path it mounts, it publishes only 47811 and 47812 on the
// Mac's loopback, and it never gets host networking, privileges or the Docker
// socket. The sandbox exists so development never reaches the real Kinfold.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = join(import.meta.dir, '..')
const SANDBOX_DIR = join(ROOT, 'docker', 'dev')
const COMPOSE_PATH = join(SANDBOX_DIR, 'compose.yaml')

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
