// The Claude Code plugin marketplace in this repo (.claude-plugin/ and
// claude-plugin/): its shape, the one Kinfold release its setup skill names,
// and the npm fields that make the package findable. The plugin must wire
// nothing, since `kinfold install` already writes the hooks and the search
// server, and a second copy would capture every event twice.

import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MANIFEST_PATH, PLUGIN_DIR, REGISTRY_PATH, SKILL_PATH, pinnedVersions, stampPluginVersion, stampSkill } from './plugin-listing'

const ROOT = join(import.meta.dir, '..')

interface Marketplace {
  name: string
  owner: unknown
  description: unknown
  plugins: { name: string; source: string }[]
}

type Manifest = Record<string, unknown>

const readJson = <T>(path: string): T => JSON.parse(readFileSync(join(ROOT, path), 'utf8')) as T

describe('plugin listing', () => {
  test('the marketplace lists one plugin, kinfold, from ./claude-plugin', () => {
    const market = readJson<Marketplace>('.claude-plugin/marketplace.json')
    expect(market.name).toBe('kinfold')
    expect(market.owner).toEqual({ name: 'Yahya Fakhroji' })
    expect(typeof market.description).toBe('string')
    expect(market.plugins).toHaveLength(1)
    expect(market.plugins[0]?.name).toBe('kinfold')
    expect(market.plugins[0]?.source).toBe('./claude-plugin')
  })

  test("the manifest names kinfold, its licence and its repo, and carries Kinfold's own version", () => {
    const manifest = readJson<Manifest>('claude-plugin/.claude-plugin/plugin.json')
    // `claude plugin validate --strict` fails a manifest with no version, and the plugin changes only when the release it names does.
    expect(manifest.version).toBe(readJson<{ version: string }>('package.json').version)
    expect(manifest.name).toBe('kinfold')
    expect(manifest.license).toBe('Apache-2.0')
    expect(manifest.repository).toBe('https://github.com/yahyafakhroji/kinfold')
    expect(manifest.homepage).toBe('https://github.com/yahyafakhroji/kinfold')
    expect(manifest.author).toEqual({ name: 'Yahya Fakhroji' })
  })

  test('the plugin README gives the line that installs it from this marketplace', () => {
    expect(readFileSync(join(ROOT, PLUGIN_DIR, 'README.md'), 'utf8')).toContain('/plugin install kinfold --marketplace yahyafakhroji/kinfold')
  })

  test('the plugin wires nothing: no hooks, no commands, no search server', () => {
    const manifest = readJson<Manifest>('claude-plugin/.claude-plugin/plugin.json')
    for (const key of ['hooks', 'mcpServers', 'commands']) expect(key in manifest).toBe(false)
    for (const name of ['hooks', 'commands', '.mcp.json']) expect(existsSync(join(ROOT, PLUGIN_DIR, name))).toBe(false)
  })

  test('the skill runs only when the user asks, and every npx names the released version', () => {
    const skill = readFileSync(join(ROOT, SKILL_PATH), 'utf8')
    const { version } = readJson<{ version: string }>('package.json')
    const frontmatter = skill.slice(0, skill.indexOf('\n---\n', 4))
    expect(skill).toStartWith('---\n')
    expect(frontmatter.split('\n')).toContain('disable-model-invocation: true')
    const commands = skill.match(/npx[^`\n]*/g) ?? []
    expect(commands.length).toBeGreaterThanOrEqual(2)
    for (const command of commands) expect(command).toStartWith(`npx -y kinfold@${version} install`)
    expect(pinnedVersions(skill).every((pinned) => pinned === version)).toBe(true)
    expect(skill).not.toContain('@latest')
  })

  test('the skill shows a dry run and leaves the real install to the user', () => {
    const skill = readFileSync(join(ROOT, SKILL_PATH), 'utf8')
    // Without --yes the dry run stops with no terminal: it cannot ask about an observer.
    expect(skill).toContain('install --dry-run --yes')
    // A real install with --yes would print the recovery code into the agent's transcript.
    expect(skill).toContain('Do not run it yourself, even if asked, and never add `--yes` to it')
    expect(skill).toContain('does not exist')
  })

  test('the plugin README has the 40 words the directory asks for', () => {
    const words = readFileSync(join(ROOT, PLUGIN_DIR, 'README.md'), 'utf8').split(/\s+/).filter((word) => word !== '')
    expect(words.length).toBeGreaterThanOrEqual(40)
  })

  test('pinnedVersions reads release and prerelease versions', () => {
    expect(pinnedVersions('npx -y kinfold@0.7.3 install, then kinfold@0.8.0-beta.1')).toEqual(['0.7.3', '0.8.0-beta.1'])
    expect(pinnedVersions('npx kinfold install')).toEqual([])
  })
})

describe('stamping the plugin version', () => {
  const SKILL = 'Run `npx -y kinfold@0.7.3 install --dry-run --yes`.\nThen `npx -y kinfold@0.7.3 install`.\nIf npm answers that version 0.7.3 does not exist, wait.\n'

  test('stampSkill moves every mention to the new version', () => {
    const next = stampSkill(SKILL, '0.8.0')
    expect(pinnedVersions(next)).toEqual(['0.8.0', '0.8.0'])
    expect(next).toContain('that version 0.8.0 does not exist')
    expect(next).not.toContain('0.7.3')
  })

  test('stampSkill takes a prerelease whole and leaves none of the old one', () => {
    const beta = stampSkill(SKILL, '0.8.0-beta.1')
    expect(pinnedVersions(beta)).toEqual(['0.8.0-beta.1', '0.8.0-beta.1'])
    expect(beta).toContain('that version 0.8.0-beta.1 does not exist')
    expect(pinnedVersions(stampSkill(beta, '0.8.0'))).toEqual(['0.8.0', '0.8.0'])
    expect(stampSkill(beta, '0.8.0')).not.toContain('beta')
  })

  test('stampSkill keeps the sentence end after a version', () => {
    expect(stampSkill('Use kinfold@0.7.3. Then stop.', '0.8.0')).toBe('Use kinfold@0.8.0. Then stop.')
  })

  test('stampSkill refuses a skill that names no version', () => {
    expect(() => stampSkill('Run `npx kinfold install`.', '0.8.0')).toThrow('nothing to stamp')
  })

  test('stampPluginVersion writes the skill and the manifest once, then reports no change', () => {
    const root = mkdtempSync(join(tmpdir(), 'kinfold-plugin-'))
    try {
      mkdirSync(join(root, 'claude-plugin/skills/setup'), { recursive: true })
      mkdirSync(join(root, 'claude-plugin/.claude-plugin'), { recursive: true })
      writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '0.8.0' }))
      writeFileSync(join(root, SKILL_PATH), SKILL)
      writeFileSync(join(root, MANIFEST_PATH), `${JSON.stringify({ name: 'kinfold', version: '0.7.3', license: 'Apache-2.0' }, null, 2)}\n`)
      writeFileSync(join(root, REGISTRY_PATH), `${JSON.stringify({ $schema: 'https://example.test/2025-12-11/server.schema.json', version: '0.7.3', packages: [{ identifier: 'kinfold', version: '0.7.3' }] }, null, 2)}\n`)
      expect(stampPluginVersion(root)).toBe(true)
      expect(pinnedVersions(readFileSync(join(root, SKILL_PATH), 'utf8'))).toEqual(['0.8.0', '0.8.0'])
      const manifest = readFileSync(join(root, MANIFEST_PATH), 'utf8')
      expect(JSON.parse(manifest)).toEqual({ name: 'kinfold', version: '0.8.0', license: 'Apache-2.0' })
      expect(manifest.endsWith('}\n')).toBe(true)
      expect(JSON.parse(readFileSync(join(root, REGISTRY_PATH), 'utf8'))).toEqual({ $schema: 'https://example.test/2025-12-11/server.schema.json', version: '0.8.0', packages: [{ identifier: 'kinfold', version: '0.8.0' }] })
      expect(stampPluginVersion(root)).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('the checked-in skill and manifest already name the package version', () => {
    const { version } = readJson<{ version: string }>('package.json')
    const skill = readFileSync(join(ROOT, SKILL_PATH), 'utf8')
    expect(stampSkill(skill, version)).toBe(skill)
  })
})

describe('npm listing', () => {
  test('the package names its registry entry and the words people search for', () => {
    const pkg = readJson<{ homepage?: string; mcpName?: string; keywords?: string[]; dependencies?: unknown }>('npm/kinfold/package.json')
    // The MCP Registry compares this with the entry's name to the letter, in the GitHub login's exact case.
    expect(pkg.mcpName).toBe('io.github.yahyafakhroji/kinfold')
    for (const word of ['agent-memory', 'claude-code', 'codex', 'mcp', 'mcp-server', 'local-first']) expect(pkg.keywords).toContain(word)
    expect(pkg.homepage).toBe('https://hiyahya.dev/kinfold/')
    expect(pkg.dependencies).toBeUndefined()
  })
})

describe('MCP Registry entry', () => {
  test('the registry entry names the npm package, its exact version and the mcp command', () => {
    const { version } = readJson<{ version: string }>('package.json')
    const npm = readJson<{ name: string; mcpName: string }>('npm/kinfold/package.json')
    const entry = readJson<{ $schema: string; name: string; description: string; version: string; packages: Record<string, unknown>[] }>(REGISTRY_PATH)
    expect(entry.$schema).toBe('https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json')
    expect(entry.name).toBe(npm.mcpName)
    // The registry refuses a longer description.
    expect(entry.description.length).toBeLessThanOrEqual(100)
    expect(entry.description).toContain('kinfold install')
    expect(entry.version).toBe(version)
    expect(entry.packages).toHaveLength(1)
    expect(entry.packages[0]).toMatchObject({ registryType: 'npm', identifier: npm.name, version, transport: { type: 'stdio' }, packageArguments: [{ type: 'positional', value: 'mcp' }] })
  })
})
