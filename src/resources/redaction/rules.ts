// What the edge pipeline treats as secret. Bump RULES_VERSION whenever a rule
// changes, so the leak scanner knows to re-check rows stored under older rules.

export const RULES_VERSION = 6

export type EntropyMode = 'keyed' | 'strict'

// ---- Paths whose contents are never captured -------------------------------

const ENV_FILE = /^\.env(\..+)?$/
const ENV_TEMPLATE = /\.(example|sample|template|dist)$/
const SENSITIVE_PATHS: readonly RegExp[] = [
  /\.(pem|key|p12|pfx|jks|keystore|tfvars)$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/,
  /(^|\/)\.(npmrc|netrc|pypirc|pgpass|git-credentials)$/,
  /(^|\/)\.aws\/credentials$/,
  /(^|\/)\.kube\/config$/,
  /(^|\/)\.docker\/config\.json$/,
]

export function isSensitivePath(path: string, extra: readonly RegExp[] = []): boolean {
  const normalized = path.replace(/\\/g, '/')
  const name = normalized.slice(normalized.lastIndexOf('/') + 1)
  if (ENV_FILE.test(name) && !ENV_TEMPLATE.test(name)) return true
  return [...SENSITIVE_PATHS, ...extra].some((pattern) => pattern.test(normalized))
}

// ---- Commands whose output is never captured -------------------------------

/**
 * Decide whether a shell command's output must be withheld from memory.
 *
 * Called for every Bash-like tool call, with the raw command string, before
 * the output is redacted. Returning true replaces the whole output with a
 * metadata marker, so pattern redaction never gets a chance to miss anything.
 *
 * Inputs look like: `printenv`, `env | grep AWS`, `cat .env`, `cat .env.example`,
 * `gh auth token`, `kubectl get secret db -o yaml`, `echo $PATH`, `git log`.
 *
 * Trade-off: every command you match loses its output from memory entirely,
 * including the useful parts. Every command you miss falls back to pattern
 * redaction, which only catches secrets in formats it knows.
 */
export function isSensitiveCommand(command: string): boolean {
  return command.split(SEGMENT_SEPARATOR).some(isSensitiveSegment)
}

const SEGMENT_SEPARATOR = /\|\||&&|[|;\n]/
/** Prefixes that run the next word as the command. RTK is how Claude Code's rtk hook rewrites `cat` and `grep`. */
const PASSTHROUGH_WRAPPERS = new Set(['rtk', 'sudo', 'command', 'exec', 'time', 'nohup', 'xargs'])
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
/** `.key` and `.pem` alone are jq filters or globs far more often than file names. */
const BARE_EXTENSION = /^\.(pem|key|p12|pfx|jks|keystore|tfvars)$/i
const SECRET_VARIABLE = /\$\{?([A-Za-z_][A-Za-z0-9_]*)/g

/** Matched in order from the command word on; flags may sit between the parts. */
const CREDENTIAL_COMMANDS: readonly (readonly string[])[] = [
  ['gh', 'auth', 'token'],
  ['aws', 'configure', 'get'],
  ['aws', 'configure', 'export-credentials'],
  ['aws', 'sts', 'get-session-token'],
  ['kubectl', 'get', 'secret'],
  ['kubectl', 'get', 'secrets'],
  ['kubectl', 'describe', 'secret'],
  ['gcloud', 'auth', 'print-access-token'],
  ['gcloud', 'auth', 'print-identity-token'],
  ['vault', 'read'],
  ['vault', 'kv', 'get'],
  ['op', 'read'],
  ['op', 'item', 'get'],
  ['heroku', 'auth:token'],
  ['security', 'find-generic-password'],
  ['security', 'find-internet-password'],
]

function wordsOf(segment: string): string[] {
  return segment
    .trim()
    .split(/\s+/)
    .map((word) => word.replace(/^[<>]+/, '').replace(/^\$\(|^`/, '').replace(/[)`]+$/, '').replace(/^['"]|['"]$/g, ''))
    .filter((word) => word !== '')
}

function withoutWrappers(words: string[]): string[] {
  let start = 0
  while (start < words.length && (ASSIGNMENT.test(words[start]!) || PASSTHROUGH_WRAPPERS.has(words[start]!))) start++
  return words.slice(start)
}

function hasInOrder(words: readonly string[], parts: readonly string[]): boolean {
  if (words[0] !== parts[0]) return false
  let next = 1
  for (const word of words.slice(1)) if (word === parts[next]) next++
  return next === parts.length
}

function isEnvDump(head: string, args: readonly string[]): boolean {
  const operands = args.filter((arg) => !arg.startsWith('-'))
  switch (head) {
    case 'printenv':
      return operands.length === 0 || operands.some((name) => SECRET_KEY_NAME.test(name))
    case 'export':
    case 'declare':
    case 'typeset':
      return operands.length === 0
    case 'set':
      return args.length === 0
    default:
      return false
  }
}

function namesSensitivePath(segment: string): boolean {
  return wordsOf(segment).some((word) => !word.startsWith('-') && !BARE_EXTENSION.test(word) && isSensitivePath(word))
}

/**
 * Whether a command names a sensitive file. Such a command may be writing the
 * file (`echo KEY=... >> .env`, a heredoc), so its own text can hold the secret.
 */
export function commandNamesSensitivePath(command: string): boolean {
  return command.split(SEGMENT_SEPARATOR).some(namesSensitivePath)
}

function isSensitiveSegment(segment: string): boolean {
  const words = wordsOf(segment)
  if (namesSensitivePath(segment)) return true

  const command = withoutWrappers(words)
  const [head, ...args] = command
  if (head === undefined) return false
  if (head === 'env') {
    // `env` alone dumps the environment; `env FOO=1 bun test` just runs bun.
    const rest = args.filter((arg) => !arg.startsWith('-') && !ASSIGNMENT.test(arg))
    return rest.length === 0 || isSensitiveSegment(rest.join(' '))
  }
  if (isEnvDump(head, args)) return true
  if (CREDENTIAL_COMMANDS.some((parts) => hasInOrder(command, parts))) return true
  return [...segment.matchAll(SECRET_VARIABLE)].some((match) => SECRET_KEY_NAME.test(match[1]!))
}

// ---- Secrets in known formats: the whole match is the secret ---------------

export interface FormatRule {
  readonly name: string
  readonly pattern: RegExp
}

/**
 * What may stand right before a secret. `\b` alone missed one at the start of a
 * line of JSON text, where the break is the two characters `\n` and the `n`
 * joins the secret's first letter into one word. The same goes for the other
 * JSON escapes, `\x07`, a percent escape (`%3D`) and the `m` that ends a
 * terminal colour code.
 */
const START = String.raw`(?:\b|(?<=\\[bfnrt]|\\u[0-9A-Fa-f]{4}|\\x[0-9A-Fa-f]{2}|%[0-9A-Fa-f]{2}|\[[0-9;]{0,16}m))`

/** Finds `source` wherever `START` allows a secret to begin. */
const startingWith = (source: string): RegExp => new RegExp(START + source, 'g')

/** Private key blocks are not here: one pattern for them was quadratic, so pem-keys.ts walks the text for them first. */
export const FORMAT_RULES: readonly FormatRule[] = [
  { name: 'anthropic_key', pattern: startingWith(String.raw`sk-ant-[A-Za-z0-9_-]{20,}`) },
  { name: 'openrouter_key', pattern: startingWith(String.raw`sk-or-(?:v1-)?[A-Za-z0-9]{32,}`) },
  { name: 'openai_key', pattern: startingWith(String.raw`sk-(?!ant-|or-)(?:proj-)?[A-Za-z0-9_-]{20,}`) },
  { name: 'aws_access_key', pattern: startingWith(String.raw`(?:AKIA|ASIA)[0-9A-Z]{16}\b`) },
  { name: 'github_token', pattern: startingWith(String.raw`(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})`) },
  { name: 'slack_token', pattern: startingWith(String.raw`xox[abposr]-[A-Za-z0-9-]{10,}`) },
  { name: 'google_api_key', pattern: startingWith(String.raw`AIza[0-9A-Za-z_-]{35}`) },
  { name: 'stripe_key', pattern: startingWith(String.raw`[rs]k_live_[A-Za-z0-9]{16,}`) },
  { name: 'gitlab_token', pattern: startingWith(String.raw`glpat-[A-Za-z0-9_-]{20,}`) },
  // The length keeps settings such as npm_config_registry out.
  { name: 'npm_token', pattern: startingWith(String.raw`npm_[A-Za-z0-9]{36,}`) },
  { name: 'jwt', pattern: startingWith(String.raw`eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`) },
  // Runs after the full-format rules, so what it finds is a fragment: a model
  // quoting `sk-or-v1-` plus the first few characters of a real key (seen live).
  // A bare prefix or a placeholder such as `sk-ant-...` has no key characters and stays.
  { name: 'key_fragment', pattern: startingWith(String.raw`(?:sk-or-v1-|sk-or-(?!v1-)|sk-ant-|sk-proj-|github_pat_|gh[pousr]_|xox[abposr]-)[A-Za-z0-9_-]+`) },
]

// ---- Secrets after a prefix: group 1 is kept, group 2 is the secret --------

// A key name is a run of [A-Za-z0-9_.-] holding one of these words, or a word ending in _pwd.
// Both patterns below start at the word, not at the start of the run: a pattern that first
// ate the run and then backed up looking for the word did so again from every position in
// it, which on a long dotted or base64url run took seconds to minutes (the capture hook was
// killed and the event lost). The rest of the name after the word is capped at
// KEY_NAME_TAIL_CHARS for the same reason; no real key name comes near it.
const KEY_WORD = String.raw`password|passwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|account[_-]?key|credential`
const KEY_NAME_TAIL_CHARS = 256

/** A key name that suggests its value is a secret: the word anywhere in the text, or a name ending in _pwd. */
export const SECRET_KEY_NAME = new RegExp(String.raw`${KEY_WORD}|[A-Za-z0-9_]_pwd(?![A-Za-z0-9])`, 'i')

/** Words a quoted value may have and still be taken whole as a passphrase; a longer one is a sentence, and is read as if unquoted. */
const MAX_PASSPHRASE_WORDS = 8

/**
 * A value inside `quote`, up to the closing one: spaces and punctuation are
 * part of it, a line break is not. `escaped` is the same inside a JSON string,
 * where both quotes have a backslash before them. No match, so the value is
 * read as if unquoted, when the quote is never closed, when the value starts as
 * code or a variable does (`"token=" + id + "..."`, `"$TOKEN"`), and when it
 * already holds a marker, which the closing quote would cut in half.
 */
function quotedValue(quote: string, escaped: boolean): string {
  const open = escaped ? String.raw`(?<=\\${quote})` : String.raw`(?<=(?<!\\)${quote})`
  const isValue = String.raw`(?![\s"'\x60,;{}<>$+()\[\]&|?:.=])(?![^${quote}\r\n]*<redacted )`
  return String.raw`${open}${isValue}${quotedWords(quote, escaped, MAX_PASSPHRASE_WORDS)}`
}

/** Up to `max` words and the spaces after them, when the closing quote comes next. */
function quotedWords(quote: string, escaped: boolean, max: number): string {
  const plain = String.raw`[^${quote}\\\s]`
  const escape = escaped ? String.raw`\\(?!${quote})` : String.raw`\\[^\r\n]`
  const word = `(?:${plain}|${escape})${plain}*(?:${escape}${plain}*)*`
  const close = escaped ? String.raw`(?=\\${quote})` : `(?=${quote})`
  return String.raw`${word}(?:[ \t]+${word}){0,${max - 1}}[ \t]*${close}`
}

const QUOTES: readonly (readonly [quote: string, escaped: boolean])[] = [['"', false], ["'", false], ['"', true], ["'", true]]
const QUOTED_VALUES = QUOTES.map(([quote, escaped]) => quotedValue(quote, escaped)).join('|')

/** The key name, from the word on, and what stands between it and its value. */
const KEYED = String.raw`(?:(?:${KEY_WORD})s?[A-Za-z0-9_.-]{0,${KEY_NAME_TAIL_CHARS}}|(?<=[A-Za-z0-9_])_pwd)\b\s*(?:\\?["']\s*)?[:=]\s*`

/**
 * What versions before 4 left of a quoted passphrase: they redacted its first
 * word, so the rest stands between that marker and the closing quote. No more
 * words than such a passphrase had left, so a sentence stays readable. The
 * blank is ruled out before the look back, which would otherwise read a long
 * run of spaces again from every one of them.
 */
const QUOTED_REST = QUOTES.map(([quote, escaped]) =>
  String.raw`(?![ \t])(?<=${escaped ? '\\\\' : '(?<!\\\\)'}${quote}<redacted type="keyed_value" ref="[^"<>]{1,40}"/>[ \t]*)(?![^${quote}\r\n]*<redacted )${quotedWords(quote, escaped, MAX_PASSPHRASE_WORDS - 1)}`).join('|')

export const PREFIXED_RULES: readonly FormatRule[] = [
  // A raw @ belongs to the password up to the last one before the host, which ends at a `/`, `?`, `#` or quote.
  // Starts at `://` and looks back for the scheme, for the reason above: eating a dotted run first and then looking for `://` was quadratic.
  { name: 'url_credentials', pattern: new RegExp(String.raw`((?<=${START}[a-z][a-z0-9+.-]*):\/\/[^\s:/@]+:)([^\s@/]+(?:@[^\s@/?#\\\"'\x60<>]+)*)(?=@)`, 'gi') },
  { name: 'bearer_token', pattern: new RegExp(String.raw`(${START}(?:Bearer|Basic)\s+)([A-Za-z0-9._~+/=-]{16,})`, 'g') },
  // Before keyed_value, so the only markers it meets are ones that were stored.
  { name: 'keyed_value_rest', pattern: new RegExp(String.raw`(${KEYED}\\?["']<redacted type="keyed_value" ref="[^"<>]{1,40}"/>[ \t]*)(${QUOTED_REST})`, 'gi') },
  {
    name: 'keyed_value',
    // Group 1 starts at the word; the part of the name before it is left in place either way, since group 1 is kept.
    pattern: new RegExp(String.raw`(${KEYED}(?:\\?["'])?)(${QUOTED_VALUES}|[^\s"'\x60,;{}<>]+)`, 'gi'),
  },
]

/** Filters keyed values that are config, not secrets: `max_tokens=4096`, `token: true`, `$TOKEN`. */
export function looksLikeSecretValue(value: string): boolean {
  return value.length >= 6
    && /[A-Za-z]/.test(value)
    && !/^(true|false|null|none|undefined)$/i.test(value)
    && !value.startsWith('$')
    && !value.startsWith('{{')
    && !value.startsWith('<redacted')
}

// ---- Unnamed random strings ------------------------------------------------

/** The letter of an escaped line break or tab (`\n`, `\t`) is not part of the token after it. */
export const ENTROPY_TOKEN = /(?!(?<=\\)[bfnrt])[A-Za-z0-9_+=-]{24,}/g
const ENTROPY_THRESHOLD_BITS = 4.0
const MIN_STRICT_HEX_LENGTH = 32

export function shannonEntropy(text: string): number {
  const counts = new Map<string, number>()
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1)
  let bits = 0
  for (const count of counts.values()) {
    const p = count / text.length
    bits -= p * Math.log2(p)
  }
  return bits
}

/** Hex strings (commit hashes, checksums) only count in strict mode. */
export function looksRandom(token: string, mode: EntropyMode): boolean {
  if (/^[0-9a-f]+$/i.test(token)) return mode === 'strict' && token.length >= MIN_STRICT_HEX_LENGTH
  return /[A-Za-z]/.test(token) && /[0-9]/.test(token) && shannonEntropy(token) >= ENTROPY_THRESHOLD_BITS
}
