// OpenCode: a plugin file under ~/.config/opencode/plugins (the V2 plugin
// contract, so 2.0 or later) and an MCP entry in opencode.json. The folder is
// under XDG_CONFIG_HOME when that is set, on every OS
// (packages/util/src/global-roots.ts in OpenCode 2.x, read 2026-12-24), and
// OPENCODE_CONFIG_DIR replaces it outright (opencodeConfigDir). Built from
// recorded payloads in test/fixtures/opencode/ (src/plugins/adapters/opencode.ts).
// The plugin captures every event itself, and takes no context back.

import { detectOpenCode } from '../detectors'
import { legacyShimRemoval, opencodeInstallActions, opencodeUninstallActions, opencodeWiringLine, opencodeWiringState } from '../host-wiring'
import { opencodeEnvs } from '../../../resources/install-plan/env'
import { opencodeMcpInstallActions, opencodeMcpUninstallActions } from '../../../resources/install-plan/mcp-wiring'
import { opencodeTuiInstallActions, opencodeTuiUninstallActions } from '../families/opencode-tui'
import type { AgentProfile, Capabilities } from '../profile'

const CAPABILITIES: Capabilities = { capture: 'full', context: { sessionStart: false, prompt: false }, search: true, observer: true }

export const OPENCODE_PROFILE: AgentProfile = {
  id: 'opencode',
  name: 'OpenCode',
  observerLogin: { provider: 'opencode-cli' },
  family: 'opencode-plugin',
  verification: 'live',
  capabilities: () => CAPABILITIES,
  limit: () => null,
  // A 1.x OpenCode is refused even under --hosts, so the detector stays custom.
  detection: (env, forced) => detectOpenCode(env, forced),
  wiring: {
    install: async (env, options) => [...(await opencodeInstallActions(env, options?.opencodeAssets)), ...opencodeTuiInstallActions(env), ...opencodeMcpInstallActions(env), ...legacyShimRemoval(env)],
    uninstall: (env) => opencodeEnvs(env).flatMap((each) => [...opencodeUninstallActions(each), ...opencodeTuiUninstallActions(each), ...opencodeMcpUninstallActions(each)]),
    // A plugin file by our name that is not ours is not our wiring.
    state: (env) => {
      const state = opencodeWiringState(env)
      return state === 'foreign' ? 'unknown' : state
    },
    line: (env) => opencodeWiringLine(env),
  },
  manualSteps: () => [],
}
