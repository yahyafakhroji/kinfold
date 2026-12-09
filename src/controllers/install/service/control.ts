// How the installer starts, stops and inspects Kinfold's background service.
// Everything platform-specific (launchctl, lsof, the plist) lives behind this
// interface, so the install, encrypt and update flows never name an OS tool.

import { linkedServiceFor } from '../../wsl/linked-service'
import { type InstallEnv, platformOf } from '../../../resources/install-plan/env'
import { LaunchAgentService } from './launch-agent-service'
import { ScheduledTaskService } from './scheduled-task-service'
import { SystemdUserService } from './systemd-service'
import type { ServiceControl } from '../../../resources/install-plan/ports'

/** The service for this platform; a WSL distro linked to a Windows install sees that install's task. */
export function serviceFor(env: InstallEnv): ServiceControl {
  const platform = platformOf(env)
  switch (platform.os) {
    case 'macos': return new LaunchAgentService(env)
    case 'linux': return (platform.wsl ? linkedServiceFor(env) : null) ?? new SystemdUserService(env)
    case 'windows': return new ScheduledTaskService(env)
  }
}

/** The injected service, else this platform's. An injected null means "no service". */
export function serviceOf(env: InstallEnv): ServiceControl | null {
  return env.service !== undefined ? env.service : serviceFor(env)
}

/**
 * serviceOf, with a service that cannot be set up here counted as none: the
 * callers that stop or start the daemon must never touch one they cannot run.
 */
export function managedServiceOf(env: InstallEnv): ServiceControl | null {
  const service = serviceOf(env)
  return service !== null && service.unavailableReason() === null ? service : null
}
