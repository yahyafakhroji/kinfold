import { expect, test } from 'bun:test'
import { promptForRecall, searchablePrompt, splitPrompt } from '../../context/prompt-text'
import { cleanText } from '../../capture/prepare'

const PASTED = 'Claude pasted this <pasted_content id="bb24">\nthe sqlite3mc build log\n</pasted_content id="bb24"> fix it'

test('pasted content tags and their ids are stripped; the paste is kept apart from the user\'s own words', () => {
  expect(splitPrompt(PASTED)).toEqual({ own: 'Claude pasted this fix it', pasted: ['the sqlite3mc build log'] })
})

test('a paste cut off before its closing tag is still a paste', () => {
  expect(splitPrompt('look at <pasted_content id="9f">first lines of a long')).toEqual({ own: 'look at', pasted: ['first lines of a long'] })
  expect(splitPrompt('look at <pasted_content>a plain closing</pasted_content> now')).toEqual({ own: 'look at now', pasted: ['a plain closing'] })
})

test('blocks an agent adds are dropped whole; command arguments stay as the user\'s words', () => {
  const text = '<system-reminder>internal rules here</system-reminder>\n<command-name>/review</command-name><command-message>review</command-message>'
    + '<command-args>the parser change</command-args><local-command-stdout>noise output</local-command-stdout> please'
  expect(splitPrompt(text)).toEqual({ own: 'the parser change please', pasted: [] })
})

test('the searchable text holds no wrapper and no id', () => {
  const text = searchablePrompt(PASTED)
  expect(text).toBe('Claude pasted this fix it\nthe sqlite3mc build log')
  expect(text).not.toContain('pasted_content')
  expect(text).not.toContain('bb24')
})

test('the hook\'s form puts the user\'s words before the paste, so a cut keeps them', () => {
  const long = `<pasted_content id="aa11">${'x '.repeat(3_000)}</pasted_content id="aa11"> why does the build fail`
  const recall = promptForRecall(long).slice(0, 2_000)
  expect(recall.startsWith('why does the build fail')).toBe(true)
  expect(splitPrompt(recall).own).toBe('why does the build fail')
  expect(recall).not.toContain('aa11')
})

test('a prompt with no wrappers passes through as typed', () => {
  expect(promptForRecall('how do we pin bun in CI?')).toBe('how do we pin bun in CI?')
  expect(splitPrompt('how do we pin bun in CI?')).toEqual({ own: 'how do we pin bun in CI?', pasted: [] })
})

test('private spans never reach recall, inside a paste or across its tag, and come out as storage writes them', () => {
  const plain = 'deploy with <private>my card 4111 1111 1111 1111</private> please'
  expect(promptForRecall(plain)).toBe('deploy with <private/> please')
  expect(promptForRecall(plain)).toBe(cleanText(plain, 'promptText', { hmacKey: 'k' }).value)
  const pasted = 'why <pasted_content id="a1">log <private>zanzibar</private> end</pasted_content id="a1"> <private>quokka <pasted_content id="b2">wombat</private> tail'
  const recall = promptForRecall(pasted)
  for (const word of ['zanzibar', 'quokka', 'wombat']) expect(recall).not.toContain(word)
  expect(recall).toContain('tail')
})

test('a block of one kind is dropped inside an unclosed block of another', () => {
  expect(splitPrompt('why <system-reminder>open <command-name>/review</command-name> tail')).toEqual({ own: 'why <system-reminder>open tail', pasted: [] })
  expect(splitPrompt('<system-reminder>a</system-reminder> b <system-reminder>c')).toEqual({ own: 'b <system-reminder>c', pasted: [] })
})

test('whitespace around a line break collapses to the break, and other runs of spaces to one', () => {
  expect(splitPrompt('<pasted_content>a \t b \r\n\n  c\u00a0d</pasted_content>').pasted).toEqual(['a b\nc\u00a0d'])
})

// Four times the text may take about four times as long; a scan that starts again at every tag takes sixteen.
const RUNAWAYS: readonly [string, string][] = [
  ['unclosed system reminders', '<system-reminder>x '],
  ['reminders whose tag never ends', '<system-reminder '],
  ['unclosed blocks of every kind', '<system-reminder><command-name><command-message><local-command-stdout>'],
  ['command arguments whose tag never ends', '<command-args '],
  ['paste tags that never end', '<pasted_content '],
  ['closing paste tags that never end', '<pasted_content></pasted_content '],
  ['a run of non-breaking spaces', '\u00a0'],
]
for (const [name, unit] of RUNAWAYS) {
  test(`time grows with the text, not its square: ${name}`, () => {
    const time = (chars: number): number => {
      const text = unit.repeat(Math.ceil(chars / unit.length))
      return Math.min(...Array.from({ length: 3 }, () => {
        const from = performance.now()
        promptForRecall(text)
        return performance.now() - from
      }))
    }
    time(20_000)
    const small = time(100_000)
    expect(time(400_000)).toBeLessThan(Math.max(20, small * 9))
  })
}
