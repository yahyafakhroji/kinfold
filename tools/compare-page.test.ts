// docs/compare.md sets Kinfold beside other agent memory. A claim about
// another tool is only as good as its source, so every such cell names one,
// and every source carries its link and the date it was read.

import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '..')
const PAGE = join(ROOT, 'docs', 'compare.md')
const text = existsSync(PAGE) ? readFileSync(PAGE, 'utf8') : ''
const rows = text
  .split('\n')
  .filter((line) => line.startsWith('| '))
  .map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim()))
const sources = new Map([...text.matchAll(/^(\d+)\. (.+)$/gm)].map((match) => [match[1]!, match[2]!]))

describe('comparison page', () => {
  test('the table compares Kinfold with six other tools', () => {
    expect(rows[0]).toEqual(['Tool', 'Shared between agents', 'Where memory is kept', 'Encrypted at rest', 'Who writes a memory', 'Price'])
    expect(rows.slice(2).map((row) => row[0])).toEqual(['Kinfold', 'claude-mem', 'basic-memory', 'mem0', 'Claude Code', 'Codex', 'Copilot'])
  })

  test('each cell about another tool names its source', () => {
    expect(rows.length).toBeGreaterThan(3)
    for (const row of rows.slice(3)) for (const cell of row.slice(1)) expect(`${row[0]}: ${cell}`).toMatch(/<sup>\d+<\/sup>$/)
  })

  test('each source used is listed with a link and the date it was read, and none is listed unused', () => {
    const used = new Set([...text.matchAll(/<sup>(\d+)<\/sup>/g)].map((match) => match[1]!))
    expect(used.size).toBeGreaterThan(5)
    expect([...sources.keys()].sort()).toEqual([...used].sort())
    for (const [number, line] of sources) expect(`${number}. ${line}`).toMatch(/\]\(https:\/\/\S+\), read \d{4}-\d{2}-\d{2}\.$/)
  })

  test('the sources are numbered from 1 with no gap, so Markdown shows the numbers the cells use', () => {
    const numbers = [...text.matchAll(/^(\d+)\. /gm)].map((match) => Number(match[1]))
    expect(numbers).toEqual(numbers.map((_, index) => index + 1))
  })

  test('each line under "Where the others are stronger" names its source', () => {
    const section = text.split('## Where the others are stronger')[1]?.split('\n## ')[0] ?? ''
    const bullets = section.split('\n').filter((line) => line.startsWith('- '))
    expect(bullets.length).toBeGreaterThan(4)
    for (const bullet of bullets) expect(bullet).toMatch(/<sup>\d+<\/sup>/)
  })

  test('each relative link on the page points at a file that exists', () => {
    const targets = [...text.matchAll(/\]\((?!https?:|#)([^)#]+)(?:#[^)]*)?\)/g)].map((match) => match[1]!)
    expect(targets.length).toBeGreaterThan(3)
    for (const target of targets) expect(`${target}: ${existsSync(join(ROOT, 'docs', target))}`).toBe(`${target}: true`)
  })

  test('the page says where the others are stronger and follows the docs rules', () => {
    expect(text).toContain('## Where the others are stronger')
    expect(text.trimEnd().endsWith('[Back to the README](../README.md)')).toBe(true)
    expect(readFileSync(join(ROOT, 'README.md'), 'utf8')).toContain('| [Comparison](docs/compare.md) |')
  })
})
