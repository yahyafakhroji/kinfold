// The person marks a few of the judge's memories themselves, one key each,
// without seeing what the judge said. Ten marks in with one key only, they
// are told that this confirms nothing and may stop.

import { clean } from '../../../src/controllers/install/prompt/clean'
import type { TerminalIO } from '../../../src/resources/install-plan/ports'
import type { Mark } from './judge'

export interface CheckItem {
  prompt: string
  previous: string | null
  memories: readonly { title: string; narrative: string }[]
}

const KEYS: Readonly<Record<string, Mark>> = { u: 'useful', r: 'related', n: 'unrelated' }
export const keyOf = (mark: Mark): string => Object.keys(KEYS).find((key) => KEYS[key] === mark)!
const GO_ON = 'g'
/** After this many marks with one key and no other, the person is offered to stop. */
const SAME_KEY_MARKS = 10
const HELP = 'u = would have helped, r = same topic but no help, n = unrelated, q = stop here (your marks are kept)'
const MAX_PROMPT = 1_500
const MAX_TEXT = 500

/** Stored text may hold anything: each line without control characters, so none of it can drive the terminal. */
const shown = (text: string, max: number): string => text.slice(0, max).split('\n').map(clean).join('\r\n    ')

/** The one mark all of them are; null when they differ or there are none. */
export const onlyMark = (marks: readonly Mark[]): Mark | null => (marks.length > 0 && marks.every((mark) => mark === marks[0]) ? marks[0]! : null)

export const oneKeyText = (mark: Mark, count: number): string => `You pressed ${keyOf(mark)} for all ${count}. Marks made with one key cannot confirm the judge.`

/** `already` are the marks made before a stop. False when the person stopped before the end. */
export async function handCheck(io: TerminalIO, items: readonly CheckItem[], save: (item: number, memory: number, mark: Mark) => void, already: readonly Mark[] = []): Promise<boolean> {
  const line = (text = ''): void => io.write(`${text}\r\n`)
  const keys = io.keys()[Symbol.asyncIterator]()
  /** What the next key in `answers` stands for; null when the person stops. */
  const nextOf = async <T>(answers: Readonly<Record<string, T>>): Promise<T | null> => {
    for (;;) {
      const key = await keys.next()
      if (key.done === true || key.value.name === 'ctrl-c' || key.value.name === 'ctrl-d') return null
      if (key.value.name !== 'char') continue
      const typed = key.value.char.toLowerCase()
      if (typed === 'q') return null
      if (answers[typed] !== undefined) return answers[typed]
    }
  }
  let made = already
  let offered = false
  /** True to go on. The key pressed so far is no answer here, so a run of it stops and gets read. */
  const goesOn = async (): Promise<boolean> => {
    const only = onlyMark(made)
    if (offered || only === null || made.length < SAME_KEY_MARKS) return true
    offered = true
    line()
    line(oneKeyText(only, made.length))
    io.write(`  q = stop here (your marks are kept), ${GO_ON} = go on? `)
    const answer = await nextOf({ [GO_ON]: true })
    line(answer === null ? 'stopped' : 'going on')
    return answer !== null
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
        const mark = await nextOf(KEYS)
        line(mark ?? 'stopped')
        if (mark === null) return false
        save(index, place, mark)
        made = [...made, mark]
        const isLast = index === items.length - 1 && place === item.memories.length - 1
        if (!isLast && !await goesOn()) return false
      }
    }
    return true
  } finally {
    io.setRaw(false)
    await keys.return?.()
  }
}
