import { describe, expect, test } from 'bun:test'
import { stripPrivateSpans } from '../../redaction/private-spans'

/** What storage did before the walk, kept here as the reference. */
const reference = (text: string): string => text.replace(/<private>[\s\S]*?<\/private>/gi, '<private/>')

describe('stripPrivateSpans', () => {
  test('replaces each span, over line breaks and in any case, and counts them', () => {
    expect(stripPrivateSpans('a <private>one\ntwo</private> b <PRIVATE>three</Private> c')).toEqual({ value: 'a <private/> b <private/> c', spans: 2 })
  })

  test('a span with no closing tag is kept as typed, and so is a lone closing tag', () => {
    for (const text of ['a </private> b <private>never closed', 'no tags at all', '']) {
      expect(stripPrivateSpans(text)).toEqual({ value: text, spans: 0 })
    }
    expect(stripPrivateSpans('<private>a</private> then <private>open').value).toBe('<private/> then <private>open')
  })

  test('gives what the pattern gave on every arrangement of tags', () => {
    const pieces = ['<private>', '</private>', '<PRIVATE>', '<private/>', 'x', '\n', 'İ']
    let state = 11
    const next = (): number => (state = (state * 1_103_515_245 + 12_345) & 0x7fffffff) >> 8
    const samples = Array.from({ length: 5_000 }, () => Array.from({ length: 1 + (next() % 8) }, () => pieces[next() % pieces.length]!).join(''))
    expect(samples.filter((text) => stripPrivateSpans(text).value !== reference(text))).toEqual([])
  })
})
