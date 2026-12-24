// What of a prompt recall may search on. Agents wrap parts of what the user
// sends: Claude Code marks a paste with `<pasted_content id="bb24">` and adds
// system reminders and slash-command blocks. Searched as typed, the tag names
// and ids became query terms ("pasted", "content", "bb24") and a long paste
// pushed the user's own words out of the 2,000 characters the hook sends. Here
// wrapper tags and ids go, agent-added blocks go whole, and a paste is kept
// apart from the user's own words so terms can rank those first. Pure string
// work, safe for the hook's hot path: it never logs or keeps the text.

import { stripPrivateSpans } from '../redaction/private-spans'

/** Blocks the agent adds around or beside the user's words: dropped with what they hold. */
const DROPPED_BLOCKS = ['system-reminder', 'command-name', 'command-message', 'local-command-stdout', 'local-command-stderr', 'user-prompt-submit-hook']
/** Tags whose content is the user's own words: the tags go, the words stay. */
const UNWRAPPED_TAGS = ['command-args']

// A tag's attributes stop at the next `<` too: a tag that never ends then costs its own length, not the rest of the text.
const PASTE_OPEN = /<pasted_content\b[^<>]*>/i
const PASTE_CLOSE = /<\/pasted_content\b[^<>]*>/i
const DROPPED_OPEN = new RegExp(`<(${DROPPED_BLOCKS.join('|')})\\b[^<>]*>`, 'gi')
const DROPPED_CLOSE: ReadonlyMap<string, RegExp> = new Map(DROPPED_BLOCKS.map((name) => [name, new RegExp(`</${name}\\s*>`, 'gi')]))
const UNWRAPPED = new RegExp(`</?(?:${UNWRAPPED_TAGS.join('|')})\\b[^<>]*>`, 'gi')

/**
 * Takes the agent's blocks out, a space in place of each. An opening tag with
 * no closing one is kept with its text. One walk forward: once a block's
 * closing tag is not found, no later one of its kind can have one, so the rest
 * of the text is searched at most once per kind.
 */
function withoutDroppedBlocks(text: string): string {
  const open = new RegExp(DROPPED_OPEN)
  const unclosed = new Set<string>()
  const kept: string[] = []
  let from = 0
  for (let start = open.exec(text); start !== null; start = open.exec(text)) {
    const name = start[1]!.toLowerCase()
    if (unclosed.has(name)) continue
    const close = new RegExp(DROPPED_CLOSE.get(name)!)
    close.lastIndex = open.lastIndex
    if (close.exec(text) === null) {
      unclosed.add(name)
      continue
    }
    kept.push(text.slice(from, start.index))
    from = close.lastIndex
    open.lastIndex = from
  }
  return [...kept, text.slice(from)].join(' ')
}

export interface PromptParts {
  /** The user's own words, wrappers removed, spaces collapsed. */
  own: string
  /** Each paste's content, in order. */
  pasted: string[]
}

/** Each run of whitespace is matched once and then looked into: a pattern that wants a line break inside the run starts again at each of its characters. */
const tidy = (text: string): string => text.replace(/[ \t]+/g, ' ').replace(/\s+/g, (run) => (run.includes('\n') ? '\n' : run)).trim()

/** Splits on paste tags; a paste whose closing tag was cut off runs to the end. */
export function splitPrompt(text: string): PromptParts {
  const own: string[] = []
  const pasted: string[] = []
  let rest = withoutDroppedBlocks(text).replace(UNWRAPPED, ' ')
  for (;;) {
    const open = PASTE_OPEN.exec(rest)
    if (open === null) {
      own.push(rest)
      break
    }
    own.push(rest.slice(0, open.index))
    const after = rest.slice(open.index + open[0].length)
    const close = PASTE_CLOSE.exec(after)
    pasted.push(close === null ? after : after.slice(0, close.index))
    if (close === null) break
    rest = after.slice(close.index + close[0].length)
  }
  return { own: tidy(own.join(' ')).replace(/\n/g, ' ').replace(/ {2,}/g, ' '), pasted: pasted.map(tidy).filter((part) => part !== '') }
}

/** Own words, then each paste, with no tag or id: what the embedder is given. */
export function searchablePrompt(text: string): string {
  const { own, pasted } = splitPrompt(text)
  return [own, ...pasted].filter((part) => part !== '').join('\n')
}

/**
 * The form the hook sends: own words first, then each paste in a bare tag
 * (no id), so the daemon can still tell them apart and a cut at the request's
 * size limit drops paste before it drops the user's words. Private spans are
 * stripped first, as storage strips them, so they never leave the hook. A
 * prompt with no wrapper is otherwise returned as typed.
 */
export function promptForRecall(typed: string): string {
  const text = stripPrivateSpans(typed).value
  const { own, pasted } = splitPrompt(text)
  if (pasted.length === 0 && own === tidy(text)) return text
  return [own, ...pasted.map((part) => `<pasted_content>\n${part}\n</pasted_content>`)].filter((part) => part !== '').join('\n')
}
