// Which credential each route accepts, and the extra checks a cookie request
// must pass. Existing API routes keep the Bearer token and never start taking
// the cookie; only the routes the dashboard calls take either. A browser
// sends the cookie on its own, and to every port of 127.0.0.1, so it never
// counts alone: the page sends its session's page key (auth.ts) in a custom
// header, which no other page can read, and which a cross-site form or a
// simple fetch cannot add without a CORS preflight, which this server never
// answers. A state-changing request also needs our exact Origin. A few GETs change something too (a backup
// download records a backup, the update view uses up its banner, the central
// check calls the hub, the model list starts a CLI), and the cookie's SameSite
// rule ignores the port, so a page on another 127.0.0.1 port could send them
// with the cookie. Those GETs must come from our own origin as the browser
// itself reports it. Two things the browser asks for itself, with none of the
// page's headers: the page's own address, which holds no data, and the two
// files the page offers, which need a one-use ticket the page asked for.

import { type DashboardAuth, sessionFromCookie } from './auth'

export type Access = 'public' | 'token' | 'either' | 'cookie'

export type Credential = 'token' | 'cookie' | 'none'

export type AccessResult = { ok: true; via: Credential } | { ok: false; status: 401 | 403; error: string }

export const REQUEST_HEADER = 'x-sam-request'
const SAFE_METHODS = new Set(['GET', 'HEAD'])
const EITHER_EXACT = new Set(['/central/status', '/observer/settings', '/embedding/settings', '/observer/test', '/observer/recheck', '/observer/models', '/observer/claude-token', '/metrics/summary', '/update', '/update/auto', '/update/settings', '/update/install', '/backup', '/restore', '/restore/upload', '/restore/undo', '/restore/status'])
const EITHER_PREFIXES = ['/data/', '/memory/']
// The claim is public like the session exchange: each carries its own single-use secret in the body, and the own-page check keeps other web pages out.
const PUBLIC_DASHBOARD = new Set(['/dashboard/login', '/dashboard/session', '/dashboard/claim'])

export function accessFor(path: string): Access {
  // `kinfold dashboard` holds its lease and asks for codes with the token; a browser never can.
  if (path === '/dashboard/login-code' || path === '/dashboard/offer' || path === '/dashboard/close' || path.startsWith('/dashboard/lease/')) return 'token'
  if (PUBLIC_DASHBOARD.has(path) || path.startsWith('/dashboard/assets/')) return 'public'
  if (path === '/dashboard' || path.startsWith('/dashboard/')) return 'cookie'
  if (EITHER_EXACT.has(path) || EITHER_PREFIXES.some((prefix) => path.startsWith(prefix))) return 'either'
  return 'token'
}

export function dashboardOrigin(port: number): string {
  return `http://127.0.0.1:${port}`
}

const hasOwnOrigin = (request: Request, port: number): boolean => request.headers.get('origin') === dashboardOrigin(port)

/** What a sign-in needs, before the page has a key: Origin, custom header; the Host check already ran before this. */
export function isOwnPageRequest(request: Request, port: number): boolean {
  return hasOwnOrigin(request, port) && request.headers.get(REQUEST_HEADER) === '1'
}

export function isStateChanging(method: string): boolean {
  return !SAFE_METHODS.has(method)
}

/** The page's own address, in both spellings: the browser opens it with the cookie only. */
const APP_PAGES: ReadonlySet<string> = new Set(['/dashboard', '/dashboard/'])

/** The files the page offers. With the cookie each needs `?ticket=`; the CLI's token needs none. */
export const DOWNLOADS: ReadonlySet<string> = new Set(['/backup', '/dashboard/daemon-log'])

/** GETs with a side effect: /backup snapshots the store and records a backup, /update shows its banner once, /central/status?check=1 calls the hub, /observer/models starts an agent's CLI or asks a model service. */
const SIDE_EFFECT_READS = new Set(['/backup', '/update', '/central/status', '/observer/models'])

/**
 * Whether a GET came from our own page. Sec-Fetch-Site is set by the browser
 * and a page cannot change it; a page on another port of 127.0.0.1 reads
 * `same-site`, never `same-origin`. A browser too old to send it must show
 * our Origin, or a Referer on it.
 */
export function isOwnPageRead(request: Request, port: number): boolean {
  const site = request.headers.get('sec-fetch-site')
  if (site !== null) return site === 'same-origin'
  if (hasOwnOrigin(request, port)) return true
  return request.headers.get('referer')?.startsWith(`${dashboardOrigin(port)}/`) === true
}

export interface AccessDeps {
  port: number
  hasToken: (header: string | null) => boolean
  auth: DashboardAuth
}

/**
 * An Authorization header decides on its own: a wrong token is 401 even with
 * a good cookie. Without one, a cookie counts only where the route takes it.
 */
export function checkAccess(request: Request, access: Access, deps: AccessDeps): AccessResult {
  if (access === 'public') return { ok: true, via: 'none' }
  const authorization = request.headers.get('authorization')
  if (authorization !== null) {
    if (access === 'cookie' || !deps.hasToken(authorization)) return { ok: false, status: 401, error: 'unauthorized' }
    return { ok: true, via: 'token' }
  }
  const session = sessionFromCookie(request.headers.get('cookie'))
  if (access === 'token' || !deps.auth.hasSession(session)) return { ok: false, status: 401, error: 'unauthorized' }
  return checkPage(request, session, deps)
}

/** What a request with a live session must show besides the cookie. */
function checkPage(request: Request, session: string | null, deps: AccessDeps): AccessResult {
  const url = new URL(request.url)
  const changes = isStateChanging(request.method)
  if (changes ? !hasOwnOrigin(request, deps.port) : SIDE_EFFECT_READS.has(url.pathname) && !isOwnPageRead(request, deps.port)) return { ok: false, status: 403, error: 'forbidden origin' }
  if (!changes && APP_PAGES.has(url.pathname)) return { ok: true, via: 'cookie' }
  if (!changes && DOWNLOADS.has(url.pathname)) {
    return deps.auth.redeemDownload(session, url.pathname, url.searchParams.get('ticket'))
      ? { ok: true, via: 'cookie' }
      : { ok: false, status: 401, error: 'this download was already started or waited too long; start it again from the dashboard' }
  }
  return deps.auth.hasPageKey(session, request.headers.get(REQUEST_HEADER)) ? { ok: true, via: 'cookie' } : { ok: false, status: 401, error: 'unauthorized' }
}
