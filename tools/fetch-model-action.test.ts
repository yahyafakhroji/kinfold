import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { LOCAL_MODEL_FILES } from '../src/resources/vectors/local-model'

const ROOT = join(import.meta.dir, '..')
const SCRIPT = join(ROOT, '.github', 'actions', 'fetch-model', 'fetch.sh')
const read = (...path: string[]): string => readFileSync(join(ROOT, '.github', ...path), 'utf8')
const folders: string[] = []

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

/** Runs fetch.sh with a fake bun that fails the first `failures` calls. */
function run(failures: number): { exitCode: number | null; calls: number } {
  const folder = mkdtempSync(join(tmpdir(), 'kinfold-fetch-model-'))
  folders.push(folder)
  const calls = join(folder, 'calls')
  writeFileSync(join(folder, 'bun'), `#!/usr/bin/env bash\necho call >> "$CALLS"\n[ "$(wc -l < "$CALLS")" -gt ${failures} ]\n`)
  chmodSync(join(folder, 'bun'), 0o755)
  const result = Bun.spawnSync(['bash', SCRIPT], {
    env: { ...process.env, PATH: `${folder}${delimiter}${process.env.PATH ?? ''}`, CALLS: calls, MODEL_RETRY_WAIT_SECONDS: '0' },
  })
  return { exitCode: result.exitCode, calls: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').length : 0 }
}

describe('the fetch-model action', () => {
  // Git Bash rewrites PATH entries, so the fake bun is only sure to win elsewhere.
  test.skipIf(process.platform === 'win32')('retries a failed download and stops after the third', () => {
    expect(run(0)).toEqual({ exitCode: 0, calls: 1 })
    expect(run(2)).toEqual({ exitCode: 0, calls: 3 })
    expect(run(9)).toEqual({ exitCode: 1, calls: 3 })
  })

  test('caches every downloaded file, with the same paths and key for restore and save', () => {
    const [, restore = '', save = ''] = read('actions', 'fetch-model', 'action.yml').split(/uses: actions\/cache\/(?:restore|save)@/)
    for (const step of [restore, save]) {
      for (const file of Object.values(LOCAL_MODEL_FILES)) {
        if (file.url !== undefined) expect(step).toContain(`.cache/embed-model/${file.name}\n`)
      }
      expect(step).toContain("key: embed-model-${{ hashFiles('src/resources/vectors/local-model.ts') }}")
      expect(step).toContain('enableCrossOsArchive: true')
    }
  })

  test('no workflow downloads the model past the cache', () => {
    for (const path of [['workflows', 'ci.yml'], ['workflows', 'release-build.yml'], ['actions', 'build-program', 'action.yml']]) {
      const text = read(...path)
      expect(text).toContain('uses: ./.github/actions/fetch-model')
      expect(text).not.toContain('tools/fetch-model.ts')
    }
  })
})
