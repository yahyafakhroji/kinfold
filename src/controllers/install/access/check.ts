// Who can read the data dir, asked through one check per platform: modes on
// macOS and Linux, the access list on Windows. install applies the fixes a check
// plans; status prints its lines.

import { type InstallEnv, platformOf } from '../../../resources/install-plan/env'
import { posixModeAccess } from './posix-modes'
import { windowsAclAccess } from './windows-acl'
import type { DataDirAccess } from '../../../resources/install-plan/ports'

/** The injected env.dataDirAccess, else the platform's. */
export function dataDirAccessFor(env: InstallEnv): DataDirAccess {
  if (env.dataDirAccess !== undefined) return env.dataDirAccess
  switch (platformOf(env).os) {
    case 'macos':
    case 'linux':
      return posixModeAccess(env)
    case 'windows':
      return windowsAclAccess(env)
  }
}
