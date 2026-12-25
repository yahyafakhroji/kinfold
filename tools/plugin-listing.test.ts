// The Claude Code plugin marketplace in this repo (.claude-plugin/ and
// claude-plugin/): its shape, the one Kinfold release its setup skill names,
// and the npm fields that make the package findable. The plugin must wire
// nothing, since `kinfold install` already writes the hooks and the search
// server, and a second copy would capture every event twice.

import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { PLUGIN_DIR, SKILL_PATH, pinnedVersions } from './plugin-listing'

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
    expect(skill).toContain('Do not run it yourself')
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
