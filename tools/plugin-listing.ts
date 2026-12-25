// The Claude Code plugin in claude-plugin/ names one exact Kinfold release in
// its setup skill (`npx -y kinfold@<version> install`), because a plugin
// directory refuses a launcher without an exact version. This file reads the
// versions the skill names; tools/plugin-listing.test.ts checks them against
// package.json.

export const PLUGIN_DIR = 'claude-plugin'
export const SKILL_PATH = 'claude-plugin/skills/setup/SKILL.md'

const VERSION = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?`

/** Every version that follows `kinfold@` in the text, in order, duplicates kept. */
export function pinnedVersions(skillText: string): string[] {
  return [...skillText.matchAll(new RegExp(`kinfold@(${VERSION})`, 'g'))].map((match) => match[1] ?? '')
}
