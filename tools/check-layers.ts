// The import rule for src/: a group may import from itself and from groups
// below it, never from a group above. Static and dynamic imports, re-exports
// and new URL('<file>', import.meta.url) paths all count, type-only imports
// included. CI runs this in the types job.

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path/posix'

export const GROUPS = ['system', 'resources', 'plugins', 'controllers', 'ui'] as const

export interface Dependency {
  from: string
  to: string
  line: number
  kind: 'import' | 'dynamic-import' | 'url'
}

const ROOT = join(import.meta.dir.replaceAll('\\', '/'), '..')

/** Today's upward dependencies, as `<from> -> <to>`. The check fails when one is added or when one listed here is gone, so the list only shrinks. */
export const ALLOWED_UPWARD: readonly string[] = [
  'src/plugins/agents/families/json-agent.ts -> src/controllers/mcp/read-reporter.ts',
  'src/plugins/agents/profiles/continue.ts -> src/controllers/mcp/read-reporter.ts',
  'src/plugins/agents/profiles/crush.ts -> src/controllers/mcp/read-reporter.ts',
  'src/plugins/agents/profiles/goose.ts -> src/controllers/mcp/read-reporter.ts',
  'src/plugins/agents/profiles/kilo-code.ts -> src/controllers/mcp/read-reporter.ts',
  'src/plugins/plugins/recorder.ts -> src/controllers/cli/record.ts',
  'src/resources/context/daemon.ts -> src/controllers/daemon/daemon-info.ts',
  'src/resources/context/prompt-query.ts -> src/controllers/mcp/fts.ts',
  'src/resources/context/related.ts -> src/controllers/mcp/fusion.ts',
  'src/resources/install-plan/claude-hooks.ts -> src/plugins/agents/families/json-hooks.ts',
  'src/resources/install-plan/detectors.ts -> src/plugins/agents/profile.ts',
  'src/resources/install-plan/entry.ts -> src/plugins/agents/families/hook-shell.ts',
  'src/resources/install-plan/env.ts -> src/controllers/install/access/check.ts',
  'src/resources/install-plan/env.ts -> src/controllers/install/disk/check.ts',
  'src/resources/install-plan/env.ts -> src/controllers/install/program-files.ts',
  'src/resources/install-plan/env.ts -> src/controllers/install/prompt/frame.ts',
  'src/resources/install-plan/env.ts -> src/controllers/install/prompt/prompts.ts',
  'src/resources/install-plan/env.ts -> src/controllers/install/prompt/terminal.ts',
  'src/resources/install-plan/env.ts -> src/controllers/install/service/control.ts',
  'src/resources/install-plan/env.ts -> src/plugins/adapters/host-version.ts',
  'src/resources/install-plan/host-wiring.ts -> src/controllers/install/detect.ts',
  'src/resources/install-plan/host-wiring.ts -> src/controllers/install/host-hooks.ts',
  'src/resources/install-plan/host-wiring.ts -> src/plugins/adapters/host-version.ts',
  'src/resources/install-plan/host-wiring.ts -> src/plugins/agents/families/json-hooks.ts',
  'src/resources/install-plan/host-wiring.ts -> src/plugins/agents/families/plugin-file.ts',
  'src/resources/install-plan/mcp-config.ts -> src/controllers/mcp/read-reporter.ts',
  'src/resources/install-plan/mcp-wiring.ts -> src/controllers/mcp/read-reporter.ts',
  'src/resources/install-plan/plan.ts -> src/controllers/install/daemon-client.ts',
  'src/resources/install-plan/plan.ts -> src/controllers/install/db-encryption.ts',
  'src/resources/install-plan/plan.ts -> src/controllers/install/hmac-cleanup.ts',
  'src/resources/install-plan/plan.ts -> src/controllers/install/key-store-choice.ts',
  'src/resources/install-plan/plan.ts -> src/controllers/install/launch-agent.ts',
  'src/resources/install-plan/plan.ts -> src/controllers/install/path-setup.ts',
  'src/resources/install-plan/plan.ts -> src/controllers/install/path-windows.ts',
  'src/resources/install-plan/plan.ts -> src/controllers/install/permissions.ts',
  'src/resources/install-plan/plan.ts -> src/controllers/install/program-files.ts',
  'src/resources/install-plan/plan.ts -> src/controllers/install/self-install.ts',
  'src/resources/install-plan/plan.ts -> src/controllers/install/service/control.ts',
  'src/resources/install-plan/plan.ts -> src/controllers/install/sqlite3mc-install.ts',
  'src/resources/install-plan/plan.ts -> src/controllers/install/system.ts',
  'src/resources/install-plan/plan.ts -> src/controllers/install/vec0-install.ts',
  'src/resources/install-plan/rename-migration.ts -> src/controllers/install/daemon-client.ts',
  'src/resources/install-plan/rename-migration.ts -> src/controllers/install/key-store-choice.ts',
  'src/resources/install-plan/rename-migration.ts -> src/controllers/install/launch-agent.ts',
  'src/resources/install-plan/rename-migration.ts -> src/controllers/install/opencode-shim.ts',
  'src/resources/install-plan/setup/record.ts -> src/controllers/central/mode.ts',
  'src/resources/observer/once.ts -> src/controllers/daemon/main.ts',
  'src/resources/reports/metrics.ts -> src/controllers/dashboard/kept-report.ts',
  'src/resources/store/memory-reads.ts -> src/controllers/mcp/reader.ts',
  'src/system/debug/trace.ts -> src/controllers/daemon/transcript-usage.ts',
]

const PATTERNS: ReadonlyArray<[RegExp, Dependency['kind']]> = [
  [/\b(?:from|import)\s*['"]([^'"\n]+)['"]/g, 'import'],
  [/\bimport\(\s*['"]([^'"\n]+)['"]\s*\)/g, 'dynamic-import'],
  [/\bnew URL\(\s*['"]([^'"\n]+)['"]\s*,\s*import\.meta\.url\s*\)/g, 'url'],
]

const resolve = (from: string, specifier: string): string => {
  const base = normalize(join(dirname(from), specifier))
  if (/\.(tsx?|json|txt|sh|wasm|html|css|svg|png)$/.test(base)) return base
  for (const candidate of [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
    if (existsSync(join(ROOT, candidate))) return candidate
  }
  return `${base}.ts`
}

export function dependenciesOf(file: string, text: string): Dependency[] {
  const from = file.replaceAll('\\', '/')
  const found: Array<Dependency & { at: number }> = []
  for (const [pattern, kind] of PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const specifier = match[1]!
      if (!specifier.startsWith('.')) continue
      const at = match.index! + match[0].indexOf(specifier)
      const line = text.slice(0, at).split('\n').length
      found.push({ from, to: resolve(from, specifier), line, kind, at })
    }
  }
  return found.sort((a, b) => a.at - b.at).map(({ at: _at, ...dep }) => dep)
}

const rank = (path: string): number => {
  const match = /^src\/([^/]+)\//.exec(path)
  return match === null ? -1 : GROUPS.indexOf(match[1] as (typeof GROUPS)[number])
}

const group = (path: string): string => GROUPS[rank(path)] ?? '?'

export function upward(deps: readonly Dependency[]): Dependency[] {
  return deps.filter((dep) => {
    const from = rank(dep.from)
    return from >= 0 && rank(dep.to) > from
  })
}

const pair = (dep: Dependency): string => `${dep.from} -> ${dep.to}`

export function check(deps: readonly Dependency[], allowed: readonly string[]): { fresh: Dependency[]; stale: string[] } {
  const up = upward(deps)
  const seen = new Set(up.map(pair))
  return {
    fresh: up.filter((dep) => !allowed.includes(pair(dep))),
    stale: allowed.filter((entry) => !seen.has(entry)),
  }
}

export function repoDependencies(root = ROOT): Dependency[] {
  const files = Bun.spawnSync(['git', 'ls-files', 'src'], { cwd: root }).stdout.toString().trim().split('\n').filter((file) => /\.tsx?$/.test(file))
  return files.flatMap((file) => dependenciesOf(file, readFileSync(join(root, file), 'utf8')))
}

if (import.meta.main) {
  const { fresh, stale } = check(repoDependencies(), ALLOWED_UPWARD)
  for (const dep of fresh) console.log(`${dep.from}:${dep.line} imports ${dep.to} (${group(dep.from)} -> ${group(dep.to)})`)
  for (const entry of stale) console.log(`stale exception: ${entry}`)
  process.exit(fresh.length + stale.length === 0 ? 0 : 1)
}
