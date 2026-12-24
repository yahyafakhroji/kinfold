// The walk that finds private keys must take exactly what one pattern over the
// whole block took, without scanning to the end again from every header.

import { describe, expect, test } from 'bun:test'
import { replacePrivateKeys } from '../../redaction/pem-keys'

const BREAK = String.raw`(?:\r?\n|(?:\\r)?\\n)`
const NUMBER = String.raw`(?:[ \t]*\d+(?:\t|→))?`
const HEADERS = String.raw`(?:${BREAK}${NUMBER}[ \t]*[A-Za-z-]{1,32}: [^\r\n\\"]{0,200}){1,4}(?:${BREAK}${NUMBER}[ \t]*)?`
/** The pattern before the walk, kept here as the reference. */
const OLD = new RegExp(
  String.raw`-----BEGIN [A-Z ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----|(?:${HEADERS})?(?:${BREAK}${NUMBER}[ \t]*[A-Za-z0-9+/=]+[ \t]*(?=${BREAK}|"|$))+)`,
  'g',
)

const BEGIN = '-----BEGIN ' + 'PRIVATE KEY-----'
const END = '-----END ' + 'PRIVATE KEY-----'
const PIECES = [BEGIN, BEGIN, END, BEGIN.replace('PRIVATE', 'RSA PRIVATE'), BEGIN.slice(5), '\n', '\n', '\n', '\\n', '\r\n', 'MIIEvQIBADAN', '+/ab==', 'Proc-Type: 4,ENCRYPTED', '     2\t', ' ', '"', 'then it failed.', '-----']

describe('replacePrivateKeys', () => {
  test('takes what the single pattern took on every arrangement of headers, bodies and ends', () => {
    let state = 5
    const next = (): number => (state = (state * 48_271) % 2_147_483_647)
    const samples = Array.from({ length: 20_000 }, () => Array.from({ length: 1 + (next() % 12) }, () => PIECES[next() % PIECES.length]!).join(''))
    const mark = (key: string): string => `<K ${key}>`
    expect(samples.filter((text) => replacePrivateKeys(text, mark) !== text.replace(OLD, mark))).toEqual([])
    expect(samples.filter((text) => replacePrivateKeys(text, mark) !== text).length).toBeGreaterThan(1_000)
  })
})
