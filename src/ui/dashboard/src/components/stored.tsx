import { visibleText } from '../lib/format'

/**
 * Text that came out of the store: what a person typed, or a model copied
 * from a tool. It reads in its own direction and cannot turn the words, the
 * numbers or the buttons beside it around.
 */
export function Stored({ text }: { text: string }) {
  return <bdi>{visibleText(text)}</bdi>
}
