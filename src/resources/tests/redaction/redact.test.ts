import { describe, expect, test } from 'bun:test'
import { ALL_SECRET_VALUES, FAKE_SECRETS, leakyOutput } from '../../../../test/fixtures/secrets'
import { UNKEYED_EPOCH, formatRef, markerRefs, parseRef, redactJson, redactText, refMatches, secretRef } from '../../redaction/redact'
import { FORMAT_RULES } from '../../redaction/rules'

const options = { hmacKey: 'test-hmac-key' }

const BODY = 'aB3dE6gH9j'.repeat(5)
/** One made-up secret per format rule, put together here so no scanner takes this file for a leak. */
const FORMAT_SAMPLES: Readonly<Record<string, string>> = {
  anthropic_key: `sk-ant-${BODY}`, openrouter_key: `sk-or-v1-${BODY}`, openai_key: `sk-proj-${BODY}`, aws_access_key: `AKIA${'A1B2C3D4'.repeat(2)}`,
  github_token: `ghp_${BODY}`, slack_token: `xoxb-${BODY}`, google_api_key: `AIza${BODY.slice(0, 35)}`, stripe_key: `sk_live_${BODY}`,
  gitlab_token: `glpat-${BODY}`, npm_token: `npm_${BODY}`, jwt: `eyJ${BODY}.${BODY}.${BODY}`, key_fragment: `sk-or-v1-${BODY.slice(0, 6)}`,
}

describe('redactText', () => {
  test.each(ALL_SECRET_VALUES.map((secret, index) => [index, secret]))('removes corpus secret #%d', (_index, secret) => {
    expect(redactText(leakyOutput(), 'tool.output', options).value).not.toContain(secret)
  })

  test('a private key cut off before its END line is redacted as far as it goes', () => {
    const begin = '-----BEGIN ' + 'RSA PRIVATE KEY-----'
    const body = [FAKE_SECRETS.pemBody.slice(0, 64), `${FAKE_SECRETS.pemBody.slice(10, 50)}/+ab`, FAKE_SECRETS.pemBody.slice(0, 20)]
    const cut = redactText(`${begin}\n${body.join('\n')}`, 'tool.output', options)
    for (const line of body) expect(cut.value).not.toContain(line)
    // As a file reader prints it, each line behind its number.
    for (const numbered of [(line: string, at: number) => `     ${at + 2}\t${line}`, (line: string, at: number) => `${at + 2}→${line}`]) {
      const read = redactText(`     1\t${begin}\n${body.map(numbered).join('\n')}`, 'tool.output', options)
      for (const line of body) expect(read.value).not.toContain(line)
    }
    expect(cut.notes).toEqual([{ field: 'tool.output', rule: 'pem_private_key', count: 1 }])
    const windows = redactText(`${begin}\r\n${body.join('\r\n')}\r\n`, 'f', options)
    for (const line of body) expect(windows.value).not.toContain(line)
    // As a JSON string holds it: the line breaks are the two characters backslash and n.
    const escaped = redactText(`{"private_key_pem": "${begin}\\n${body.join('\\n')}\\n"}`, 'f', options)
    for (const line of body) expect(escaped.value).not.toContain(line)
    expect(escaped.value.endsWith('"}')).toBe(true)
  })

  test('a cut-off key that is passphrase-protected loses its body too, past the header lines', () => {
    const begin = '-----BEGIN ' + 'RSA PRIVATE KEY-----'
    const body = [FAKE_SECRETS.pemBody.slice(0, 64), FAKE_SECRETS.pemBody.slice(0, 20)]
    const headers = ['Proc-Type: 4,ENCRYPTED', 'DEK-Info: AES-128-CBC,0123456789ABCDEF0123456789ABCDEF', '']
    const cut = redactText([begin, ...headers, ...body].join('\n'), 'tool.output', options)
    for (const line of body) expect(cut.value).not.toContain(line)
    const escaped = redactText(`{"key": "${[begin, ...headers, ...body].join('\\n')}"}`, 'f', options)
    for (const line of body) expect(escaped.value).not.toContain(line)
    expect(escaped.value.endsWith('"}')).toBe(true)
  })

  test('a cut-off key takes its own lines only: the text after it stays', () => {
    const begin = '-----BEGIN ' + 'PRIVATE KEY-----'
    const { value } = redactText(`${begin}\n${FAKE_SECRETS.pemBody}\n\nThe deploy then failed with exit code 3.\n`, 'f', options)
    expect(value).not.toContain(FAKE_SECRETS.pemBody)
    expect(value).toContain('The deploy then failed with exit code 3.')
    const mention = `the header is ${begin} and nothing follows\nnor here`
    expect(redactText(mention, 'f', options)).toEqual({ value: mention, notes: [] })
  })

  test.each(FORMAT_RULES.filter(({ name }) => FORMAT_SAMPLES[name] !== undefined).map(({ name }) => name))('%s is found at the start of a line of JSON text and after a colour code', (name) => {
    const secret = FORMAT_SAMPLES[name]!
    const texts = [JSON.stringify({ text: `ok\n${secret}\n` }), JSON.stringify([`ok\r\n\t${secret}`]), `\x1b[32m${secret}\x1b[0m`, JSON.stringify(`\x1b[1;32m${secret}`), JSON.stringify(`\u0007${secret}`), `?key%3D${secret}`]
    for (const text of texts) {
      const { value, notes } = redactText(text, 'f', options)
      expect(value).not.toContain(secret)
      expect(notes.map((note) => note.rule)).toContain(name)
    }
  })

  test('a bearer token is found at the start of a line of JSON text', () => {
    const token = 'abcDEF123456'.repeat(3)
    expect(redactText(JSON.stringify({ text: `ok\nBearer ${token}` }), 'f', options).value).not.toContain(token)
  })

  test('a URL password is found after a colour code', () => {
    const { value } = redactText('\x1b[32mpostgres://app:Sup3rS3cretPw@db:5432/x', 'f', options)
    expect(value).not.toContain('Sup3rS3cretPw')
    expect(value).toContain('postgres://app:')
  })

  test('an unnamed random string gets the same ref after an escaped line break as after a real one', () => {
    const strict = { ...options, entropyMode: 'strict' as const }
    for (const random of ['Qm9vT3h2Zk1xR3p4WnY5Ty8rL2Vh', '3f80838bba0e3bdacb1bd7a3e75ba97692b92ce4']) {
      const [real] = markerRefs(redactText(`ok\n${random}`, 'f', strict).value)
      expect(real).toBeDefined()
      const escaped = redactText(JSON.stringify(`ok\n${random}`), 'f', strict).value
      expect(markerRefs(escaped)).toEqual([real!])
      expect(escaped).toStartWith('"ok\\n<redacted ')
    }
  })

  test('a word that only ends like a key prefix is left alone', () => {
    const text = 'the task-force-planning-meeting-notes file, risk-assessment-of-the-new-release, C:\\temp\\task-force-planning-meeting-notes'
    expect(redactText(text, 'f', options)).toEqual({ value: text, notes: [] })
  })

  test('keeps ordinary text, config numbers and commit hashes', () => {
    const { value } = redactText(leakyOutput(), 'tool.output', options)
    expect(value).toContain('Loaded config for app')
    expect(value).toContain('max_tokens=4096')
    expect(value).toContain('commit 3f9c2a7b1d4e5f60718293a4b5c6d7e8f9012345')
  })

  test('keeps the user and host of a URL and drops only the password', () => {
    const { value } = redactText(`postgres://app:${FAKE_SECRETS.dbPassword}@db.internal:5432/app`, 'f', options)
    expect(value).toStartWith('postgres://app:<redacted type="url_credentials"')
    expect(value).toEndWith('@db.internal:5432/app')
  })

  describe('quoted values', () => {
    const cut = (text: string): string => redactText(text, 'f', options).value.replace(/<redacted type="keyed_value" ref="[^"]*"\/>/g, '<R>')

    test.each([
      ['with spaces', 'password = "correct horse battery"', 'password = "<R>"'],
      ['with a short first word', 'password: "my dog rex 2019"', 'password: "<R>"'],
      ['in single quotes, with the other quote inside', `secret: 'my "big" dog'`, `secret: '<R>'`],
      ['with punctuation that ends an unquoted value', 'password="ab,cd;ef{gh"', 'password="<R>"'],
      ['with an escaped quote inside', String.raw`{"password":"ab\"cd efgh"}`, '{"password":"<R>"}'],
      ['in JSON held in a JSON string', String.raw`{\"password\":\"hunter2abc\",\"user\":\"ann\"}`, String.raw`{\"password\":\"<R>\",\"user\":\"ann\"}`],
      ['with spaces, in JSON held in a JSON string', String.raw`{\"password\": \"my dog rex\"}`, String.raw`{\"password\": \"<R>\"}`],
      ['in a command held in a JSON string', String.raw`export DB_PASSWORD=\"my dog rex\" && run`, String.raw`export DB_PASSWORD=\"<R>\" && run`],
    ])('a value %s is redacted up to its closing quote', (_name, text, expected) => {
      expect(cut(text)).toBe(expected)
    })

    test('a value has one ref whether it is bare, quoted or in escaped JSON', () => {
      const refs = ['password=hunter2abc', 'password="hunter2abc"', String.raw`{\"password\":\"hunter2abc\"}`].map((text) => markerRefs(redactText(text, 'f', options).value))
      expect(refs).toEqual(Array.from({ length: 3 }, () => [{ epoch: 0, hex: secretRef('hunter2abc', 'test-hmac-key') }]))
    })

    test.each([
      ['an unclosed quote', 'password="my dog rex\nthen "the build" failed'],
      ['an unclosed escaped quote', String.raw`password=\"my dog rex and "more" text`],
      ['a sentence', 'token: "The one that you copied from the page you opened in the first step"'],
      ['two short strings joined', 'const token = "a" + b + "c d e f"'],
      ['code after a key name that ends a string', 'log("token:", token.slice(0, 4), "done"); log("secret: "+id+" ok")'],
      ['a variable', 'password="$DB_PASSWORD or ask"'],
    ])('%s stays as it is', (_name, text) => {
      expect(redactText(text, 'f', options)).toEqual({ value: text, notes: [] })
    })

    test('a marker inside a quoted value is not cut in half', () => {
      const { value } = redactText(`token: "Basic ${FAKE_SECRETS.bearer}"`, 'f', options)
      expect(value).toBe(`token: "Basic <redacted type="bearer_token" ref="${secretRef(FAKE_SECRETS.bearer, 'test-hmac-key')}"/>"`)
      expect(redactText(value, 'f', options).value).toBe(value)
    })
  })

  test('a token is redacted by its format alone, with no key name near it; a bare prefix or an npm setting stays', () => {
    const { value, notes } = redactText(`use ${FAKE_SECRETS.stripe}, ${FAKE_SECRETS.gitlab} and ${FAKE_SECRETS.npm}`, 'f', options)
    expect(value.replace(/ref="[^"]*"/g, '')).toBe('use <redacted type="stripe_key" />, <redacted type="gitlab_token" /> and <redacted type="npm_token" />')
    expect(notes.map((note) => note.rule)).toEqual(['stripe_key', 'gitlab_token', 'npm_token'])
    const text = 'npm_config_registry=https://registry.example; prefixes are sk_live_, glpat- and npm_, as in glpat-xxxx'
    expect(redactText(text, 'f', options)).toEqual({ value: text, notes: [] })
  })

  test('a URL password runs to the last @ before the host, and no further', () => {
    const cut = (text: string): string => redactText(text, 'f', options).value.replace(/<redacted type="url_credentials" ref="[^"]*"\/>/g, '<R>')
    expect(cut('postgres://app:p@ssw0rd@db.local/x')).toBe('postgres://app:<R>@db.local/x')
    expect(cut('postgres://app:a@b@c@db.local/x and me@example.com')).toBe('postgres://app:<R>@db.local/x and me@example.com')
    expect(cut('{"url":"postgres://app:hunter2@db","mail":"me@example.com"}')).toBe('{"url":"postgres://app:<R>@db","mail":"me@example.com"}')
    expect(cut('https://app:hunter2@host?mail=me@example.com')).toBe('https://app:<R>@host?mail=me@example.com')
  })

  test('gives the same secret the same ref and another key a different ref', () => {
    const twice = `a ${FAKE_SECRETS.github} b ${FAKE_SECRETS.github}`
    const refs = [...redactText(twice, 'f', options).value.matchAll(/ref="([0-9a-f]{8})"/g)].map((m) => m[1])
    expect(refs).toEqual([secretRef(FAKE_SECRETS.github, 'test-hmac-key'), secretRef(FAKE_SECRETS.github, 'test-hmac-key')])
    expect(secretRef(FAKE_SECRETS.github, 'other-key')).not.toBe(refs[0])
  })

  test('counts each rule per field', () => {
    const { notes } = redactText(`${FAKE_SECRETS.aws} ${FAKE_SECRETS.aws}`, 'tool.output', options)
    expect(notes).toEqual([{ field: 'tool.output', rule: 'aws_access_key', count: 2 }])
  })

  describe('key fragments', () => {
    test('a quoted key prefix with a few key characters is redacted', () => {
      const text = 'the summary file holds sk-or-v1-a1b2… in plain text, and ghp_c3d4 too'
      const { value, notes } = redactText(text, 'assistantText', options)
      expect(value).not.toContain('sk-or-v1-a1b2')
      expect(value).not.toContain('ghp_c3d4')
      expect(value).toContain('in plain text')
      expect(notes).toEqual([{ field: 'assistantText', rule: 'key_fragment', count: 2 }])
    })

    test('a bare prefix or a placeholder stays', () => {
      const text = 'OpenRouter keys start with sk-or-v1- and look like sk-ant-... in the docs'
      expect(redactText(text, 'f', options)).toEqual({ value: text, notes: [] })
    })

    test('a full key is still named by its own rule, not as a fragment', () => {
      const { notes } = redactText(`key ${FAKE_SECRETS.openrouter}`, 'f', options)
      expect(notes).toEqual([{ field: 'f', rule: 'openrouter_key', count: 1 }])
    })
  })

  describe('entropy modes', () => {
    const neutral = `build id ${FAKE_SECRETS.unnamedRandom}`
    const keyed = `signing secret: ${FAKE_SECRETS.unnamedRandom}x`

    test('keyed mode flags an unnamed random string on a neutral line but keeps it', () => {
      const result = redactText(neutral, 'f', options)
      expect(result.value).toBe(neutral)
      expect(result.notes).toEqual([{ field: 'f', rule: 'high_entropy_flagged', count: 1 }])
    })

    test('keyed mode redacts it next to a secret-looking key', () => {
      expect(redactText(keyed, 'f', options).value).not.toContain(FAKE_SECRETS.unnamedRandom)
    })

    test('strict mode redacts it everywhere, commit hashes included', () => {
      const strict = { ...options, entropyMode: 'strict' as const }
      expect(redactText(neutral, 'f', strict).value).not.toContain(FAKE_SECRETS.unnamedRandom)
      expect(redactText('commit 3f9c2a7b1d4e5f60718293a4b5c6d7e8f9012345', 'f', strict).value).toContain('high_entropy')
    })
  })
})

describe('redactJson', () => {
  test('redacts values under secret-looking keys and strings everywhere, without mutating input', () => {
    const input = {
      command: `curl -H "Authorization: Bearer ${FAKE_SECRETS.bearer}" https://api.example.com`,
      env: { OPENROUTER_API_KEY: 'plain-looking-value-123', LOG_LEVEL: 'debug' },
      args: [FAKE_SECRETS.slack],
      retries: 3,
    }
    const snapshot = structuredClone(input)
    const { value, notes } = redactJson(input, 'tool.input', options)
    const text = JSON.stringify(value)

    expect(text).not.toContain(FAKE_SECRETS.bearer)
    expect(text).not.toContain('plain-looking-value-123')
    expect(text).not.toContain(FAKE_SECRETS.slack)
    expect(text).toContain('"LOG_LEVEL":"debug"')
    expect(text).toContain('"retries":3')
    expect(notes.map((n) => n.field)).toEqual(['tool.input.command', 'tool.input.env.OPENROUTER_API_KEY', 'tool.input.args[0]'])
    expect(input).toEqual(snapshot)
  })
})

describe('epoch-tagged refs', () => {
  const tagged = { hmacKey: 'test-hmac-key', epoch: 202610 }

  test('refs name their epoch; epoch 0 writes the old untagged form', () => {
    const value = redactText(`x ${FAKE_SECRETS.github}`, 'f', tagged).value
    expect(value).toContain(`ref="e202610.${secretRef(FAKE_SECRETS.github, 'test-hmac-key')}"`)
    expect(redactText(`x ${FAKE_SECRETS.github}`, 'f', options).value).toContain(`ref="${secretRef(FAKE_SECRETS.github, 'test-hmac-key')}"`)
  })

  test('formatRef and parseRef round-trip both forms; anything else is not a ref', () => {
    for (const [hex, epoch] of [['0a1b2c3d', 0], ['0a1b2c3d', 202610], ['ffffffff', UNKEYED_EPOCH]] as const) {
      expect(parseRef(formatRef(hex, epoch))).toEqual({ epoch, hex })
    }
    expect(formatRef('0a1b2c3d', 202610)).toBe('e202610.0a1b2c3d')
    expect(parseRef('0a1b2c3d')).toEqual({ epoch: 0, hex: '0a1b2c3d' })
    for (const bad of ['', 'e.0a1b2c3d', 'e0.0a1b2c3d', '0A1B2C3D', '0a1b2c3d0', 'e202610:0a1b2c3d']) expect(parseRef(bad)).toBeNull()
  })

  test('markerRefs reads old and new markers from the same text', () => {
    const text = 'a <redacted type="openai_key" ref="0a1b2c3d"/> b <redacted type="jwt" ref="e202611.11223344"/> c <redacted type="jwt" ref="bogus"/>'
    expect(markerRefs(text)).toEqual([{ epoch: 0, hex: '0a1b2c3d' }, { epoch: 202611, hex: '11223344' }])
  })

  test('text redacted once, under either form, is not redacted again by a later epoch', () => {
    for (const first of [options, tagged]) {
      const once = redactText(leakyOutput(), 'f', first).value
      const again = redactText(once, 'f', { hmacKey: 'later-key', epoch: 202611 })
      expect(again.value).toBe(once)
      expect(again.notes.filter((note) => note.rule !== 'high_entropy_flagged')).toEqual([])
      const json = redactJson({ password: FAKE_SECRETS.dbPassword, out: once }, 'tool', first).value
      expect(redactJson(json, 'tool', { hmacKey: 'later-key', epoch: 202611 }).value).toEqual(json)
    }
  })

  test('refMatches checks a secret against a ref of any epoch through the epoch\'s key; x. refs never match', () => {
    const keys: Record<number, string> = { 0: 'legacy-key', 202610: 'oct-key' }
    const keyFor = (epoch: number): string | null => keys[epoch] ?? null
    const old = secretRef(FAKE_SECRETS.github, 'legacy-key')
    const oct = formatRef(secretRef(FAKE_SECRETS.github, 'oct-key'), 202610)
    expect(refMatches(FAKE_SECRETS.github, old, keyFor)).toBe(true)
    expect(refMatches(FAKE_SECRETS.github, oct, keyFor)).toBe(true)
    expect(refMatches(FAKE_SECRETS.aws, oct, keyFor)).toBe(false)
    expect(refMatches(FAKE_SECRETS.github, formatRef(secretRef(FAKE_SECRETS.github, 'nov-key'), 202611), keyFor)).toBe(false)
    expect(refMatches(FAKE_SECRETS.github, formatRef(old, UNKEYED_EPOCH), () => 'legacy-key')).toBe(false)
  })
})

// Rules up to version 3 took the first word of a quoted passphrase and left the rest beside its marker.
describe('the rest of a passphrase an older version cut in half', () => {
  const HALF = '<redacted type="keyed_value" ref="1a2b3c4d"/>'
  const redacted = (text: string) => redactText(text, 'text', { hmacKey: 'k' })

  test.each([
    [`password="${HALF} horse battery staple" done`, ['horse', 'battery', 'staple']],
    [`password='${HALF} horse battery staple' done`, ['horse', 'battery', 'staple']],
    [`"db_password": "${HALF},w0rd2" done`, ['w0rd2']],
    [`{\\"password\\":\\"${HALF} horse staple\\"} done`, ['horse', 'staple']],
    [`token = "${HALF} x1" done`, ['x1']],
  ])('goes: %s', (text, words) => {
    const { value, notes } = redacted(text)
    for (const word of words) expect(value).not.toContain(word)
    expect(value).toContain(HALF)
    expect(value).toContain('done')
    expect(notes).toEqual([{ field: 'text', rule: 'keyed_value_rest', count: 1 }])
    expect(redacted(value)).toEqual({ value, notes: [] })
  })

  test.each([
    `password="${HALF}" then some words "quoted"`,
    `password="${HALF}", user="someone else"`,
    `{"password":"${HALF}","note":"plain words here"}`,
    `password=${HALF} and "words after it"`,
    `password="${HALF} never closed\nnext "line"`,
    `password="${HALF} is one of the words in a long sentence about tokens"`,
    `name="${HALF} horse battery staple"`,
  ])('is not looked for elsewhere: %s', (text) => {
    expect(redacted(text)).toEqual({ value: text, notes: [] })
  })

  test.each([
    ['spaces with no closing quote', (n: number) => `password="${HALF}${' '.repeat(n)}`],
    ['spaces before the closing quote', (n: number) => `password="${HALF}${' '.repeat(n)}"`],
    ['tabs and then a word', (n: number) => `password=\\"${HALF}${'\t'.repeat(n)}x`],
    ['words with no closing quote', (n: number) => `password="${HALF}${' x'.repeat(n / 2)}`],
    ['spaces before the colon', (n: number) => `password${' '.repeat(n)}`],
    ['many markers', (n: number) => `password="${HALF} `.repeat(n / 60)],
  ])('time grows with the text: %s', (_name, text) => {
    const startedAt = performance.now()
    redacted(text(200_000))
    // A scan that starts over at every character takes minutes here.
    expect(performance.now() - startedAt).toBeLessThan(2_000)
  }, 20_000)

  test('an escaped quote ends the value, so what stands after it stays', () => {
    const { value } = redacted(`{\\"password\\":\\"${HALF} horse staple\\",\\"user\\":\\"ann\\"} and "more"`)
    expect(value).not.toContain('horse')
    expect(value).toContain('\\"user\\":\\"ann\\"} and "more"')
  })

  test('a sentence this version leaves readable is left readable the next time too', () => {
    const once = redacted('password="correct is the first of the nine words here"').value
    expect(once).toContain('first of the nine')
    expect(redacted(once)).toEqual({ value: once, notes: [] })
  })
})
