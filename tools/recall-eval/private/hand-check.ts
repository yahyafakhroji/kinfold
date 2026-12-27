// The person marks a few of the judge's memories themselves, one key each,
// without seeing what the judge said.

import { clean } from '../../../src/controllers/install/prompt/clean'
import type { TerminalIO } from '../../../src/resources/install-plan/ports'
import type { Mark } from './judge'

export interface CheckItem {
  prompt: string
  previous: string | null
  memories: readonly { title: string; narrative: string }[]
}

const KEYS: Readonly<Record<string, Mark>> = { u: 'useful', r: 'related', n: 'unrelated' }
const HELP = 'u = would have helped, r = same topic but no help, n = unrelated, q = stop here (your marks are kept)'
const MAX_PROMPT = 1_500
const MAX_TEXT = 500

/** Stored text may hold anything: each line without control characters, so none of it can drive the terminal. */
const shown = (text: string, max: number): string => text.slice(0, max).split('\n').map(clean).join('\r\n    ')

/** False when the person stopped before the end. */
export async function handCheck(io: TerminalIO, items: readonly CheckItem[], save: (item: number, memory: number, mark: Mark) => void): Promise<boolean> {
  const line = (text = ''): void => io.write(`${text}\r\n`)
  const keys = io.keys()[Symbol.asyncIterator]()
  const nextMark = async (): Promise<Mark | null> => {
    for (;;) {
      const key = await keys.next()
      if (key.done === true || key.value.name === 'ctrl-c' || key.value.name === 'ctrl-d') return null
      if (key.value.name !== 'char') continue
      const typed = key.value.char.toLowerCase()
      if (typed === 'q') return null
      if (KEYS[typed] !== undefined) return KEYS[typed]
    }
  }
  io.setRaw(true)
  try {
    for (const [index, item] of items.entries()) {
      line()
      line(`Prompt ${index + 1} of ${items.length}`)
      if (item.previous !== null) line(`  before it:\r\n    ${shown(item.previous, MAX_TEXT)}`)
      line(`  prompt:\r\n    ${shown(item.prompt, MAX_PROMPT)}`)
      line(HELP)
      for (const [place, memory] of item.memories.entries()) {
        line()
        line(`  ${place + 1}. ${shown(memory.title, MAX_TEXT)}`)
        line(`    ${shown(memory.narrative, MAX_TEXT)}`)
        io.write('  u/r/n? ')
        const mark = await nextMark()
        line(mark ?? 'stopped')
        if (mark === null) return false
        save(index, place, mark)
      }
    }
    return true
  } finally {
    io.setRaw(false)
    await keys.return?.()
  }
}
