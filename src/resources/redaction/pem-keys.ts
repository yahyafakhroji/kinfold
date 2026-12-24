// Private key blocks. Found by a walk rather than by one pattern over the whole
// block: such a pattern scanned to the end of the text for the END line again
// from every header, and the hook reads its whole input before any cap, so a
// file of headers with no END line cost it seconds and the event.

const KEY_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g
const KEY_END = /-----END [A-Z ]*PRIVATE KEY-----/g
const HEADER_START = '-----BEGIN '

/** A line break inside a key: a real one, or the backslash-n a JSON string holds. */
const PEM_BREAK = String.raw`(?:\r?\n|(?:\\r)?\\n)`
/** The line number a file reader puts before each line: `     2<tab>` or `2→`. */
const LINE_NUMBER = String.raw`(?:[ \t]*\d+(?:\t|→))?`
/** The `Proc-Type:` and `DEK-Info:` lines of a passphrase-protected key, and the blank one before its body. */
const PEM_HEADERS = String.raw`(?:${PEM_BREAK}${LINE_NUMBER}[ \t]*[A-Za-z-]{1,32}: [^\r\n\\"]{0,200}){1,4}(?:${PEM_BREAK}${LINE_NUMBER}[ \t]*)?`
/** What follows the header of a key cut off before its END line: every following line that is only base64. */
const CUT_OFF_BODY = new RegExp(String.raw`(?:${PEM_HEADERS})?(?:${PEM_BREAK}${LINE_NUMBER}[ \t]*[A-Za-z0-9+/=]+[ \t]*(?=${PEM_BREAK}|"|$))+`, 'y')

/** Where `pattern` ends when matched from `from` on; null when it does not match. */
function endOfMatch(pattern: RegExp, text: string, from: number): number | null {
  pattern.lastIndex = from
  return pattern.test(text) ? pattern.lastIndex : null
}

/**
 * Replaces every private key: a whole block, or one cut off before its END line
 * (a Read with a limit, `head`, part of an Edit), which takes its own lines and
 * nothing after them. The header alone, as prose mentions it, is no key.
 */
export function replacePrivateKeys(text: string, replace: (key: string) => string): string {
  const begin = new RegExp(KEY_BEGIN)
  const kept: string[] = []
  let from = 0
  // Once one header finds no END line, no later header can.
  let endsLeft = true
  for (;;) {
    const header = begin.exec(text)
    if (header === null) break
    const bodyAt = begin.lastIndex
    const blockEnd: number | null = endsLeft ? endOfMatch(KEY_END, text, bodyAt) : null
    endsLeft = blockEnd !== null
    const keyEnd = blockEnd ?? endOfMatch(CUT_OFF_BODY, text, bodyAt)
    if (keyEnd === null) {
      // The closing dashes of this header may open the next one.
      begin.lastIndex = header.index + HEADER_START.length
      continue
    }
    kept.push(text.slice(from, header.index), replace(text.slice(header.index, keyEnd)))
    from = keyEnd
    begin.lastIndex = keyEnd
  }
  return [...kept, text.slice(from)].join('')
}
