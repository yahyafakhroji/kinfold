import { afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DASHBOARD_SESSIONS_FILE } from '../../dashboard/auth'
import { type TempStore, openTempStore } from '../../../resources/tests/observer/test-support'
import { IMMUTABLE_ASSET_CACHE, SECURITY_HEADERS } from '../../dashboard/headers'
import { CLOSED_MESSAGE, assetListForTest } from '../../dashboard/routes'
import { ensureAppBuilt, listAssets } from '../../dashboard/app-files'
import { type DashboardRig, pageHeaders, startRig, RIG_LEASE } from './test-support'

let temp: TempStore
let rig: DashboardRig

// The daemon reads the built asset list when its routes module loads, so the app must be built first.
beforeAll(() => ensureAppBuilt(), 180_000)

beforeEach(() => {
  temp = openTempStore('sam-dashboard-security-')
  rig = startRig(temp.dataDir)
})
afterEach(async () => {
  await rig.stop()
  temp.cleanup()
})

const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
const assetPaths = (): string[] => [...listAssets()].map((name) => `/dashboard/assets/${name}`)

test('login: code with the token, session with the code, then the app page; a code works once', async () => {
  await rig.bearer('PUT', `/dashboard/lease/${RIG_LEASE}`, { mode: 'live' })
  const issued = await rig.bearer('POST', '/dashboard/login-code', { lease: RIG_LEASE })
  expect(issued.status).toBe(200)
  const { code, expiresInMs } = (await issued.json()) as { code: string; expiresInMs: number }
  expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(expiresInMs).toBe(60_000)

  const session = await rig.page('POST', '/dashboard/session', { body: { code } })
  expect(session.status).toBe(200)
  expect(await session.clone().json()).toEqual({ pageKey: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) })
  const setCookie = session.headers.get('set-cookie') ?? ''
  expect(setCookie).toMatch(/^sam_session=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=43200$/)
  const cookie = setCookie.split(';')[0]!

  const app = await rig.page('GET', '/dashboard/', { cookie })
  expect(app.status).toBe(200)
  expect(app.headers.get('content-type')).toStartWith('text/html')
  expect(await app.text()).toMatch(/\/dashboard\/assets\/index-[0-9a-f]+\.js/)

  const again = await rig.page('POST', '/dashboard/session', { body: { code } })
  expect(again.status).toBe(401)
  expect(again.headers.get('set-cookie')).toBeNull()
})

test('a wrong code, a missing code and an extra field are refused', async () => {
  expect((await rig.page('POST', '/dashboard/session', { body: { code: 'A'.repeat(43) } })).status).toBe(401)
  expect((await rig.page('POST', '/dashboard/session', { body: {} })).status).toBe(400)
  const { code } = await rig.issueCode()
  expect((await rig.page('POST', '/dashboard/session', { body: { code, admin: true } })).status).toBe(400)
  expect((await rig.page('POST', '/dashboard/session', { body: { code } })).status).toBe(200)
})

test('the login code needs the token; a cookie cannot mint one', async () => {
  const cookie = await rig.login()
  expect((await rig.page('POST', '/dashboard/login-code', { cookie })).status).toBe(401)
  expect((await rig.page('POST', '/dashboard/login-code')).status).toBe(401)
})

test('the cookie is refused on every token-only route', async () => {
  const cookie = await rig.login()
  for (const [method, path] of [['GET', '/sessions'], ['POST', '/context'], ['POST', '/observer/retry'], ['POST', '/spool/nudge'], ['GET', '/nope']] as const) {
    const response = await rig.page(method, path, { cookie, body: method === 'POST' ? {} : undefined })
    expect({ path, status: response.status }).toEqual({ path, status: 401 })
  }
})

test('the routes the dashboard calls take either the cookie or the token', async () => {
  const cookie = await rig.login()
  for (const path of ['/observer/settings', '/data/size', '/data/retention', '/data/findings', '/memory/observations', '/memory/facets', '/metrics/summary']) {
    expect({ path, cookie: (await rig.page('GET', path, { cookie })).status }).toEqual({ path, cookie: 200 })
    expect({ path, token: (await rig.bearer('GET', path)).status }).toEqual({ path, token: 200 })
    expect({ path, none: (await rig.page('GET', path)).status }).toEqual({ path, none: 401 })
  }
})

test('a wrong token next to a good cookie is 401: the Authorization header decides alone', async () => {
  const cookie = await rig.login()
  const response = await rig.page('GET', '/data/size', { cookie, headers: { authorization: `Bearer ${'0'.repeat(64)}` } })
  expect(response.status).toBe(401)
})

const STATE_CHANGING = [
  ['PUT', '/observer/settings', { host: 'opencode', provider: 'claude-cli', model: 'haiku' }],
  ['POST', '/observer/test', { host: 'opencode', provider: 'claude-cli', model: 'haiku' }],
  ['POST', '/observer/recheck', { provider: 'codex-cli' }],
  ['POST', '/data/purge', { host: 'nobody', dryRun: true }],
  ['PUT', '/data/retention', { warnBytes: 1_000_000 }],
  ['POST', '/data/scan', {}],
  ['POST', '/dashboard/logout', undefined],
] as const

test('a state-changing cookie request needs the exact Origin', async () => {
  const cookie = await rig.login()
  const variants: Record<string, Record<string, string>> = {
    'no origin': { 'x-sam-request': '1' },
    'foreign origin': { origin: 'https://evil.example', 'x-sam-request': '1' },
    'localhost origin': { origin: `http://localhost:${rig.daemon.port}`, 'x-sam-request': '1' },
    'null origin': { origin: 'null', 'x-sam-request': '1' },
  }
  for (const [method, path, body] of STATE_CHANGING) {
    for (const [name, headers] of Object.entries(variants)) {
      const response = await rig.page(method, path, { cookie, body, bare: true, headers })
      expect({ path, name, status: response.status }).toEqual({ path, name, status: 403 })
    }
  }
  const settings = await rig.page('PUT', '/observer/settings', { cookie, body: STATE_CHANGING[0][2] })
  expect(settings.status).toBe(200)
  expect(rig.logs.some((line) => line === 'request refused status=403 reason=origin method=PUT')).toBe(true)
})

test('the cookie counts only with the page key that was handed out with it', async () => {
  const cookie = await rig.login()
  const otherKey = pageHeaders(rig.origin, await rig.login())['x-sam-request']!
  const requests = [['GET', '/memory/observations', undefined], ['GET', '/data/size', undefined], ['GET', '/update', undefined], ['GET', '/dashboard/state', undefined], ['POST', '/dashboard/download', { path: '/backup' }], ...STATE_CHANGING] as const
  // What anything holding the cookie alone could send: our Origin, and the header as a sign-in sends it.
  const keys: Record<string, Record<string, string>> = { none: {}, 'the sign-in value': { 'x-sam-request': '1' }, 'the cookie itself': { 'x-sam-request': cookie.split('=')[1]! }, 'another session\'s': { 'x-sam-request': otherKey } }
  for (const [method, path, body] of requests) {
    for (const [name, headers] of Object.entries(keys)) {
      const response = await rig.page(method, path, { cookie, body, bare: true, headers: { origin: rig.origin, 'sec-fetch-site': 'same-origin', ...headers } })
      expect({ path, name, status: response.status }).toEqual({ path, name, status: 401 })
      expect(await response.json()).toEqual({ error: 'unauthorized' })
    }
  }
  // Refused, so nothing above signed it out. The page's own address is a navigation, which carries the cookie only, and holds no data.
  expect((await rig.page('GET', '/data/size', { cookie })).status).toBe(200)
  expect((await rig.page('GET', '/dashboard/', { cookie, bare: true })).status).toBe(200)
})

test('a tab left open over the update that brought page keys is told the dashboard closed, on its next request and on a reload', async () => {
  const old = 's'.repeat(43)
  await rig.bearer('PUT', `/dashboard/lease/${RIG_LEASE}`, { mode: 'print' })
  await rig.stop()
  const file = join(temp.dataDir, DASHBOARD_SESSIONS_FILE)
  const saved = JSON.parse(readFileSync(file, 'utf8')) as { leases: unknown[] }
  writeFileSync(file, JSON.stringify({ ...saved, sessions: [[createHash('sha256').update(old).digest('hex'), Date.now() + 60_000, RIG_LEASE]] }))
  rig = startRig(temp.dataDir)
  const cookie = `sam_session=${old}`
  const poll = await rig.page('GET', '/dashboard/state', { cookie, bare: true })
  expect(poll.status).toBe(401)
  expect(await poll.json()).toEqual({ error: CLOSED_MESSAGE, closed: true })
  expect((await rig.page('GET', '/dashboard/', { cookie, bare: true })).headers.get('location')).toBe('/dashboard/login#closed')
  // The command that opened it still runs, so a new sign-in works at once.
  expect((await rig.page('GET', '/data/size', { cookie: await rig.login() })).status).toBe(200)
})

test('the token path is unchanged: no Origin needed with the Bearer token', async () => {
  expect((await rig.bearer('POST', '/data/purge', { host: 'nobody', dryRun: true })).status).toBe(200)
})

test('the login exchange itself needs our Origin and header, and the Host check still runs', async () => {
  const { code } = await rig.issueCode()
  expect((await rig.page('POST', '/dashboard/session', { body: { code }, bare: true })).status).toBe(403)
  expect((await rig.page('POST', '/dashboard/session', { body: { code }, bare: true, headers: { origin: 'https://evil.example', 'x-sam-request': '1' } })).status).toBe(403)
  const cookie = await rig.login()
  expect((await rig.page('GET', '/dashboard/', { cookie, headers: { host: `evil.example:${rig.daemon.port}` } })).status).toBe(403)
  expect((await rig.page('POST', '/dashboard/session', { body: { code }, headers: { host: `evil.example:${rig.daemon.port}` } })).status).toBe(403)
})

test('signed out, the app page sends you to the login page; sign-out ends the session', async () => {
  const closed = await rig.page('GET', '/dashboard/')
  expect(closed.status).toBe(303)
  expect(closed.headers.get('location')).toBe('/dashboard/login#closed')
  await rig.issueCode()
  const away = await rig.page('GET', '/dashboard/')
  expect(away.headers.get('location')).toBe('/dashboard/login')
  const login = await rig.page('GET', '/dashboard/login')
  expect(login.status).toBe(200)
  expect(await login.text()).toMatch(/\/dashboard\/assets\/login-[0-9a-f]+\.js/)

  const cookie = await rig.login()
  const out = await rig.page('POST', '/dashboard/logout', { cookie })
  expect(out.status).toBe(204)
  expect(out.headers.get('set-cookie')).toBe('sam_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0')
  expect((await rig.page('GET', '/data/size', { cookie })).status).toBe(401)
})

test('a daemon restart keeps a live session; without its sessions file the restart signs it out', async () => {
  const cookie = await rig.login()
  await rig.stop()
  rig = startRig(temp.dataDir)
  expect((await rig.page('GET', '/metrics/summary', { cookie })).status).toBe(200)
  await rig.stop()
  rmSync(join(temp.dataDir, DASHBOARD_SESSIONS_FILE))
  rig = startRig(temp.dataDir)
  expect((await rig.page('GET', '/metrics/summary', { cookie })).status).toBe(401)
})

test('every dashboard response carries the CSP, nosniff, no-referrer and no CORS header; only a built file under its hashed name may be kept by the browser', async () => {
  const cookie = await rig.login()
  const responses = [
    await rig.page('GET', '/dashboard/login'),
    await rig.page('GET', '/dashboard/', { cookie }),
    await rig.page('GET', '/dashboard/'),
    await rig.page('GET', '/dashboard'),
    await rig.page('GET', '/dashboard/assets/missing.js'),
    await rig.page('GET', '/dashboard/assets/../routes.ts'),
    ...(await Promise.all(assetPaths().map((path) => rig.page('GET', path, { headers: { origin: 'https://evil.example' } })))),
    await rig.page('GET', '/memory/observations', { cookie }),
    await rig.page('GET', '/metrics/summary'),
    await rig.page('POST', '/data/scan', { cookie, bare: true }),
    await rig.bearer('POST', '/dashboard/login-code', { lease: RIG_LEASE }),
    await rig.page('OPTIONS', '/memory/observations', { headers: { origin: 'https://evil.example', 'access-control-request-method': 'PUT' } }),
  ]
  for (const response of responses) {
    expect(response.headers.get('content-security-policy')).toBe(CSP)
    // A served build file is the one answer that is not no-store: its name changes when its content does.
    const builtFile = response.status === 200 && new URL(response.url).pathname.startsWith('/dashboard/assets/')
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) expect(response.headers.get(name)).toBe(name === 'cache-control' && builtFile ? IMMUTABLE_ASSET_CACHE : value)
    expect([...response.headers.keys()].filter((name) => name.startsWith('access-control-'))).toEqual([])
  }
  const kept = responses.filter((response) => response.headers.get('cache-control') === IMMUTABLE_ASSET_CACHE)
  expect(kept.length).toBe(assetPaths().length)
  expect(kept.length).toBeGreaterThan(0)
  // Pages, the API and a missing file are never kept.
  for (const index of [0, 1, 4, responses.length - 1]) expect(responses[index]!.headers.get('cache-control')).toBe('no-store')
})

test('assets are served by allowlist with their types; nothing outside the build is reachable', async () => {
  const script = assetPaths().find((path) => path.endsWith('.js'))!
  const sheet = assetPaths().find((path) => path.endsWith('.css'))!
  expect((await rig.page('GET', script)).headers.get('content-type')).toBe('text/javascript; charset=utf-8')
  expect((await rig.page('GET', sheet)).headers.get('content-type')).toBe('text/css; charset=utf-8')
  for (const path of ['/dashboard/assets/routes.ts', '/dashboard/assets/%2e%2e%2froutes.ts', '/dashboard/assets/index.html', '/dashboard/assets/']) {
    expect((await rig.page('GET', path)).status).toBe(404)
  }
  expect((await rig.page('POST', script)).status).toBe(405)
})

test('no served page, asset or answer contains the daemon token, and logs hold no code or cookie', async () => {
  const cookie = await rig.login()
  const { code } = await rig.issueCode()
  const bodies = await Promise.all([
    rig.page('GET', '/dashboard/login'), rig.page('GET', '/dashboard/', { cookie }),
    ...assetPaths().map((path) => rig.page('GET', path)),
    ...['/observer/settings', '/data/size', '/data/retention', '/data/findings', '/memory/observations?q=distinctquerytext', '/memory/facets', '/metrics/summary'].map((path) => rig.page('GET', path, { cookie })),
  ].map(async (pending) => {
    const response = await pending
    return `${[...response.headers.entries()].map(([name, value]) => `${name}: ${value}`).join('\n')}\n${await response.text()}`
  }))
  for (const body of bodies) expect(body).not.toContain(rig.token)
  const log = rig.logs.join('\n')
  for (const secret of [rig.token, code, cookie.split('=')[1]!, pageHeaders(rig.origin, cookie)['x-sam-request']!, 'distinctquerytext']) expect(log).not.toContain(secret)
  expect(rig.logs.some((line) => /^dashboard GET \/memory\/observations status=200 ms=\d+$/.test(line))).toBe(true)
})

test('a cookie GET that changes something is refused from a page on another 127.0.0.1 port, which the cookie alone cannot tell apart', async () => {
  const cookie = await rig.login()
  const fromPage = (path: string, headers: Record<string, string>): Promise<Response> => rig.page('GET', path, { cookie, bare: true, headers })
  for (const path of ['/backup', '/update', '/central/status?check=1', '/observer/models?preset=nope']) {
    // What <img src> or a no-cors fetch on http://127.0.0.1:<other port> sends: the cookie, and a browser-set same-site.
    expect((await fromPage(path, { 'sec-fetch-site': 'same-site' })).status).toBe(403)
    expect((await fromPage(path, { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    expect((await fromPage(path, { 'sec-fetch-site': 'same-site', referer: `${rig.origin}/dashboard/` })).status).toBe(403)
    // A browser from before Sec-Fetch-Site: only a Referer naming our page will do.
    expect((await fromPage(path, {})).status).toBe(403)
    expect((await fromPage(path, { referer: 'http://127.0.0.1:1/evil' })).status).toBe(403)
    expect((await fromPage(path, { referer: `${rig.origin}.evil.example/` })).status).toBe(403)
  }
  expect(rig.logs.filter((line) => line.startsWith('backup written'))).toEqual([])
  // Our own page: the browser reports a same-origin request, and the page's fetches carry its key.
  const key = { 'x-sam-request': pageHeaders(rig.origin, cookie)['x-sam-request']! }
  const ownPage: Record<string, string>[] = [{ 'sec-fetch-site': 'same-origin' }, { referer: `${rig.origin}/dashboard/` }]
  for (const headers of ownPage) {
    expect((await fromPage('/update', { ...key, ...headers })).status).toBe(200)
    expect((await fromPage('/central/status?check=1', { ...key, ...headers })).status).toBe(200)
    // Past the check: the made-up preset is refused by the route itself, so this lists nothing.
    expect((await fromPage('/observer/models?preset=nope', { ...key, ...headers })).status).toBe(400)
  }
  expect((await rig.page('GET', '/update', { cookie })).status).toBe(200)
  // Reads that change nothing, and the token, are as before.
  expect((await fromPage('/data/size', { ...key, 'sec-fetch-site': 'same-site' })).status).toBe(200)
  expect((await rig.bearer('GET', '/update')).status).toBe(200)
})

test('a signed-in browser downloads a file only with a ticket the page asked for, and each ticket works once', async () => {
  const cookie = await rig.login()
  const other = await rig.login()
  const navigate = (path: string, as: string = cookie): Promise<Response> => rig.page('GET', path, { cookie: as, bare: true, headers: { 'sec-fetch-site': 'same-origin' } })
  mkdirSync(join(temp.dataDir, 'logs'), { recursive: true })
  writeFileSync(join(temp.dataDir, 'logs', 'daemon.log'), 'a line\n')
  for (const path of ['/backup', '/dashboard/daemon-log']) {
    for (const wrong of [path, `${path}?ticket=`, `${path}?ticket=${'Z'.repeat(43)}`]) expect({ wrong, status: (await navigate(wrong)).status }).toEqual({ wrong, status: 401 })
    const link = `${path}?ticket=${await rig.ticket(path, cookie)}`
    const first = await navigate(link)
    expect({ path, status: first.status }).toEqual({ path, status: 200 })
    expect(first.headers.get('content-disposition')).toStartWith('attachment; ')
    await first.arrayBuffer()
    expect((await navigate(link)).status).toBe(401)
    expect((await navigate(`${path}?ticket=${await rig.ticket(path, cookie)}`, other)).status).toBe(401)
  }
  // A backup, which is recorded, is refused to a page on another port even with a ticket.
  expect((await rig.page('GET', `/backup?ticket=${await rig.ticket('/backup', cookie)}`, { cookie, bare: true, headers: { 'sec-fetch-site': 'same-site' } })).status).toBe(403)
  expect((await navigate(`/backup?ticket=${await rig.ticket('/dashboard/daemon-log', cookie)}`)).status).toBe(401)
  // The log names the route, never the ticket.
  expect(rig.logs.join('\n')).not.toContain('ticket=')
})

test('a ticket is for the two files only, and asking for one needs the page', async () => {
  const cookie = await rig.login()
  for (const body of [{}, { path: '/data/size' }, { path: '/backup', extra: 1 }, { path: 7 }]) expect((await rig.page('POST', '/dashboard/download', { cookie, body })).status).toBe(400)
  expect((await rig.page('GET', '/dashboard/download', { cookie })).status).toBe(405)
  expect((await rig.page('POST', '/dashboard/download', { cookie, body: { path: '/backup' }, bare: true })).status).toBe(403)
  expect((await rig.page('POST', '/dashboard/download', { body: { path: '/backup' } })).status).toBe(401)
  expect((await rig.bearer('POST', '/dashboard/download', { path: '/backup' })).status).toBe(401)
})

test('a dashboard rebuilt while the daemon runs is served under its new file names, and a made-up name lists nothing', () => {
  const { isAsset, forget } = assetListForTest
  forget()
  let built = new Set(['index-aaa111.js', 'index-aaa111.css'])
  let listings = 0
  const list = (): ReadonlySet<string> => ((listings += 1), built)
  expect(isAsset('index-aaa111.js', null, list)).toBe(true)
  expect(isAsset('index-aaa111.css', null, list)).toBe(true)
  expect(listings).toBe(1)
  // `bun run dashboard:build` empties the folder and writes new hashed names.
  built = new Set(['index-bbb222.js', 'index-bbb222.css'])
  expect(isAsset('index-bbb222.js', null, list)).toBe(true)
  expect(isAsset('index-bbb222.css', null, list)).toBe(true)
  expect(isAsset('index-aaa111.js', null, list)).toBe(false)
  // A name that is no build file reads no folder; an unknown one that could be reads it once per ask.
  const before = listings
  for (const name of ['../routes.ts', 'index.html', 'A.JS', '']) expect(isAsset(name, null, list)).toBe(false)
  expect(listings).toBe(before)
  forget()
})
