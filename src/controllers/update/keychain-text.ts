// The keychain wording updates use, with no imports: the daemon's auto-update
// tick and the hook's notice load it, and neither may pull in the installer.

/** Why a run with nobody at the Mac does not install: the dialogs need someone to answer them. */
export const NEEDS_TERMINAL = "run kinfold update in a terminal: macOS asks for your password once for each of Kinfold's keychain items after an update"

/** Said once the items moved: a session opened before still runs the old program, which reads the key through `security` and is refused. */
export const RESTART_SESSIONS = "Restart any agent session you opened before this update. Kinfold's keychain items are now locked to the new program, so memory search in those sessions finds nothing, and macOS may show a keychain dialog for `security`: click Deny."

export function approvalNotice(count: number): string {
  return `macOS will ask for your password for each of Kinfold's ${count} keychain items; choose Always Allow`
}
