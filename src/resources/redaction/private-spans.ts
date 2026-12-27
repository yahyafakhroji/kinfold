// `<private>...</private>`: what the user marks as never to be remembered.
// Storage and recall both strip it here, so text kept out of the store is not
// sent to the daemon or an embedder either. No other import: the hook and the
// agent plugins load this on their hot path.

const PRIVATE_OPEN = /<private>/gi
const PRIVATE_CLOSE = /<\/private>/gi
export const PRIVATE_MARKER = '<private/>'

export interface StrippedText {
  value: string
  spans: number
}

/**
 * Replaces every private span with `<private/>`. An opening tag with no
 * closing one is kept with its text: it may be a mention of the tag, and
 * dropping the rest would lose the prompt. One walk forward that ends at the
 * first unclosed tag; a pattern over both tags scanned to the end of the text
 * again from every one of them.
 */
export function stripPrivateSpans(text: string): StrippedText {
  const open = new RegExp(PRIVATE_OPEN)
  const close = new RegExp(PRIVATE_CLOSE)
  const kept: string[] = []
  let from = 0
  for (;;) {
    open.lastIndex = from
    const start = open.exec(text)
    if (start === null) break
    close.lastIndex = open.lastIndex
    if (close.exec(text) === null) break
    kept.push(text.slice(from, start.index))
    from = close.lastIndex
  }
  return { value: [...kept, text.slice(from)].join(PRIVATE_MARKER), spans: kept.length }
}
