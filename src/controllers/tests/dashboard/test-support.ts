// Test scaffolding for the dashboard: a daemon on a temp data dir, the
// token it wrote, and the login exchange a browser would do (code, then
// session cookie). Tests only; nothing in the daemon imports it.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type DaemonOptions, type RunningDaemon, startDaemon } from '../../daemon/daemon'

export interface DashboardRig {
  daemon: RunningDaemon
  token: string
  logs: string[]
  origin: string
  url: (path: string) => string
  /** A request as our page sends it: cookie, Origin and X-SAM-Request with the page key that came with the cookie, unless overridden. */
  page: (method: string, path: string, options?: PageOptions) => Promise<Response>
  /** A request with the Bearer token, as the CLI sends it. */
  bearer: (method: string, path: string, body?: unknown) => Promise<Response>
  /** Runs the whole login as `kinfold dashboard --print` would: a lease, a code with the token, then a session with the code; returns the cookie pair. */
  login: () => Promise<string>
  /** A one-use ticket for a file, as the page asks for it before it starts the download. */
  ticket: (path: string, cookie: string) => Promise<string>
  /** The download as the browser sends it: a same-origin navigation with the ticket in the address, and none of the page's own headers. */
  download: (path: string, cookie: string) => Promise<Response>
  /** A lease held as --print holds it, then one login code under it. */
  issueCode: () => Promise<{ code: string }>
  stop: () => Promise<void>
}

export interface PageOptions {
  cookie?: string | null
  body?: unknown
  headers?: Record<string, string>
  /** Leave out Origin and X-SAM-Request. */
  bare?: boolean
}

/** The lease the rig holds; a 12 h --print lease, so tests about pages never see the dashboard close. */
export const RIG_LEASE = 'R'.repeat(43)

/** The page key each sign-in handed out, by its cookie pair, as the browser keeps the two; a second daemon on the same data folder takes both. */
const pageKeys = new Map<string, string>()

/** The headers our page adds to a request with this cookie. */
export function pageHeaders(origin: string, cookie: string | null = null): Record<string, string> {
  return { origin, 'x-sam-request': (cookie === null ? undefined : pageKeys.get(cookie)) ?? '1' }
}

/** Keeps the page key from a sign-in's answer, as the login page does. */
async function keepPageKey(response: Response): Promise<void> {
  const setCookie = response.headers.get('set-cookie')
  if (response.status !== 200 || setCookie === null) return
  const { pageKey } = (await response.clone().json()) as { pageKey: string }
  pageKeys.set(cookiePair(setCookie), pageKey)
}

export function cookiePair(setCookie: string | null): string {
  const pair = (setCookie ?? '').split(';')[0] ?? ''
  if (!pair.startsWith('sam_session=')) throw new Error('no session cookie was set')
  return pair
}

export function startRig(dataDir: string, options: Partial<DaemonOptions> = {}): DashboardRig {
  const logs: string[] = []
  const daemon = startDaemon({ dataDir, port: 0, fallbackDrainMs: 60_000, log: (line) => logs.push(line), ...options })
  const token = readFileSync(join(dataDir, 'daemon.token'), 'utf8').trim()
  const origin = `http://127.0.0.1:${daemon.port}`
  const url = (path: string): string => `${origin}${path}`
  const withBody = (body: unknown): RequestInit => (body === undefined ? {} : { body: JSON.stringify(body) })
  const page = async (method: string, path: string, opts: PageOptions = {}): Promise<Response> => {
    const response = await fetch(url(path), {
      method,
      redirect: 'manual',
      headers: {
        ...(opts.bare === true ? {} : pageHeaders(origin, opts.cookie)),
        ...(opts.cookie !== undefined && opts.cookie !== null ? { cookie: opts.cookie } : {}),
        ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...opts.headers,
      },
      ...withBody(opts.body),
    })
    if (path === '/dashboard/session' || path === '/dashboard/claim') await keepPageKey(response)
    return response
  }
  const bearer = (method: string, path: string, body?: unknown): Promise<Response> =>
    fetch(url(path), { method, redirect: 'manual', headers: { authorization: `Bearer ${token}` }, ...withBody(body) })
  const issueCode = async (): Promise<{ code: string }> => {
    await bearer('PUT', `/dashboard/lease/${RIG_LEASE}`, { mode: 'print' })
    return (await (await bearer('POST', '/dashboard/login-code', { lease: RIG_LEASE })).json()) as { code: string }
  }
  const login = async (): Promise<string> => {
    const issued = await issueCode()
    const session = await page('POST', '/dashboard/session', { body: { code: issued.code } })
    if (session.status !== 200) throw new Error(`session answered ${session.status}`)
    return cookiePair(session.headers.get('set-cookie'))
  }
  const ticket = async (path: string, cookie: string): Promise<string> => {
    const issued = await page('POST', '/dashboard/download', { cookie, body: { path } })
    if (issued.status !== 200) throw new Error(`download ticket answered ${issued.status}`)
    return ((await issued.json()) as { ticket: string }).ticket
  }
  const download = async (path: string, cookie: string): Promise<Response> =>
    page('GET', `${path}?ticket=${await ticket(path, cookie)}`, { cookie, bare: true, headers: { 'sec-fetch-site': 'same-origin' } })
  return { daemon, token, logs, origin, url, page, bearer, issueCode, login, ticket, download, stop: () => daemon.stop() }
}
