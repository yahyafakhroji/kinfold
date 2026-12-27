// The code names a memory mentions: functions, constants, flags, types and
// snake_case names. A plain word is never one, and a file path is judged by
// history.ts instead. A product name such as "OpenRouter" can match too; it does
// no harm, because check.ts asks whether a commit took the name out of the code.

/** Names read per memory. */
export const MAX_NAMES = 40

const NAME = new RegExp(String.raw`(?<![\w/.-])(?:${[
  '--[a-z][a-z-]{3,}',
  '[a-z]+[A-Z][A-Za-z0-9]{3,}',
  '[A-Z][A-Z0-9]*_[A-Z0-9_]{2,}',
  '[A-Z][a-z]+[A-Z][A-Za-z]{3,}',
  '[a-z]{3,}_[a-z_]{3,}',
].join('|')})(?![\w/-]|\.\w)`, 'g')

export function codeNames(texts: readonly string[]): string[] {
  const names = new Set<string>()
  for (const text of texts) {
    for (const [match] of text.matchAll(NAME)) {
      names.add(match.replace(/^--/, ''))
      if (names.size === MAX_NAMES) return [...names]
    }
  }
  return [...names]
}

/** Every word of the code that could be such a name, as a pattern for `git grep -E`. */
export const WORD_PATTERN = '[A-Za-z_$][A-Za-z0-9_$-]{3,}'

/**
 * The names one such word can stand for. `$` and `-` belong to some names
 * (`dry-run`) and only touch others (`$MAX_ROWS`, `rowsLeft--`, `rowCount-1`),
 * so the word counts whole, without them at its ends, and as each part between them.
 */
export function namesInWord(word: string): string[] {
  if (!/[$-]/.test(word)) return [word]
  return [...new Set([word, word.replace(/^[$-]+|[$-]+$/g, ''), ...word.split(/[$-]+/)])]
}
