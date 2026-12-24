// Absolute paths to the Windows tools install and status run, from an install's
// environment (src/system/platform/windows-tool.ts says why they are absolute).

import type { InstallEnv } from '../../resources/install-plan/env'
import { windowsToolPath } from '../../system/platform/windows-tool'

export { windowsJoin } from '../../system/platform/windows-tool'

export function windowsSystemTool(env: Pick<InstallEnv, 'envVars'>, relativePath: string): string {
  return windowsToolPath(env.envVars?.SystemRoot, relativePath)
}
