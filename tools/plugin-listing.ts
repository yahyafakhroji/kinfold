// The Claude Code plugin in claude-plugin/ names one exact Kinfold release:
// its setup skill runs `npx -y kinfold@<version> install`, because a plugin
// directory refuses a launcher without an exact version, and its manifest
// carries the same version, because `claude plugin validate --strict` fails
// without one. `bun tools/plugin-listing.ts stamp` writes package.json's
// version into both, and into server.json, the MCP Registry entry, which names
// one exact npm version too; version.yml runs it in the Version PR's commit, and
// tools/plugin-listing.test.ts fails when they disagree.

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const PLUGIN_DIR = 'claude-plugin'
export const SKILL_PATH = 'claude-plugin/skills/setup/SKILL.md'
export const MANIFEST_PATH = 'claude-plugin/.claude-plugin/plugin.json'
/** The MCP Registry entry, which release.yml publishes from the tag as it stands. */
export const REGISTRY_PATH = 'server.json'

const VERSION = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?`

/** Every version that follows `kinfold@` in the text, in order, duplicates kept. */
export function pinnedVersions(skillText: string): string[] {
  return [...skillText.matchAll(new RegExp(`kinfold@(${VERSION})`, 'g'))].map((match) => match[1] ?? '')
}

/** The skill with every `kinfold@<version>` and every "version <version>" set to `version`. */
export function stampSkill(skillText: string, version: string): string {
  if (pinnedVersions(skillText).length === 0) throw new Error('the setup skill names no kinfold@<version>; nothing to stamp')
  return skillText.replace(new RegExp(`(kinfold@|version )${VERSION}`, 'g'), (_match, lead: string) => `${lead}${version}`)
}

/** A text replace keeps a file's key order and layout, which a parse and re-print would not promise. */
const stampVersionFields = (json: string, version: string): string =>
  json.replace(/("version":\s*")[^"]*(")/g, (_match, lead: string, tail: string) => `${lead}${version}${tail}`)

/** Writes package.json's version into the skill, the plugin manifest and the registry entry. True when any file changed. */
export function stampPluginVersion(root: string): boolean {
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }
  const skillPath = join(root, SKILL_PATH)
  const skill = readFileSync(skillPath, 'utf8')
  const nextSkill = stampSkill(skill, version)
  const manifestPath = join(root, MANIFEST_PATH)
  const manifest = readFileSync(manifestPath, 'utf8')
  const nextManifest = stampVersionFields(manifest, version)
  const registryPath = join(root, REGISTRY_PATH)
  const registry = readFileSync(registryPath, 'utf8')
  const nextRegistry = stampVersionFields(registry, version)
  if (nextSkill !== skill) writeFileSync(skillPath, nextSkill)
  if (nextManifest !== manifest) writeFileSync(manifestPath, nextManifest)
  if (nextRegistry !== registry) writeFileSync(registryPath, nextRegistry)
  return nextSkill !== skill || nextManifest !== manifest || nextRegistry !== registry
}

function main(args: readonly string[]): number {
  if (args.length !== 1 || args[0] !== 'stamp') {
    console.error('usage: bun tools/plugin-listing.ts stamp')
    return 2
  }
  const root = join(import.meta.dir, '..')
  stampPluginVersion(root)
  console.log(`claude-plugin and server.json: /kinfold:setup names kinfold@${pinnedVersions(readFileSync(join(root, SKILL_PATH), 'utf8'))[0]}`)
  return 0
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
