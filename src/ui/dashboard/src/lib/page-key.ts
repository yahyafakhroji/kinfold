// The page key: made at sign-in, sent with every request beside the session
// cookie. A browser sends that cookie to every port of 127.0.0.1, while
// localStorage belongs to this address and port alone, so another local page
// has neither the key nor a way to read it. All tabs share it, and it is read
// for each request, so a reload, a second tab and a new sign-in all use the
// current one.

const KEY = 'kinfold-page-key'

export function readPageKey(): string | null {
  try {
    return localStorage.getItem(KEY)
  } catch {
    return null
  }
}

/** False in a browser that keeps nothing for this address: the page could not ask the daemon for anything. */
export function savePageKey(key: string): boolean {
  try {
    localStorage.setItem(KEY, key)
    return localStorage.getItem(KEY) === key
  } catch {
    return false
  }
}

export function forgetPageKey(): void {
  try {
    localStorage.removeItem(KEY)
  } catch {
    // Nothing was kept.
  }
}
