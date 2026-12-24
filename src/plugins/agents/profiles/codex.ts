// Codex CLI: command hooks in hooks.json and the MCP server in config.toml,
// both under CODEX_HOME (default ~/.codex).
// Built from the Codex hooks docs (learn.chatgpt.com/docs/hooks, read
// 2026-10-25), codex-rs/hooks/src/schema.rs (see src/plugins/adapters/codex.ts)
// and the MCP docs (learn.chatgpt.com/docs/extend/mcp, read 2026-12-24).
// Its observer can run on the user's own `codex` login.

import { CODEX_TRUST_NOTE, codexInstallActions, codexUninstallActions, codexWiringLine, hostWiringState } from '../host-wiring'
import type { AgentProfile, Capabilities } from '../profile'

const CAPABILITIES: Capabilities = { capture: 'full', context: { sessionStart: true, prompt: true }, search: true, observer: true }

export const CODEX_PROFILE: AgentProfile = {
  id: 'codex',
  name: 'Codex',
  observerLogin: { provider: 'codex-cli' },
  family: 'command-hooks',
  verification: 'live',
  capabilities: () => CAPABILITIES,
  limit: () => null,
  detection: { binaries: ['codex'], bundles: ['Codex.app'] },
  wiring: {
    install: async (env) => codexInstallActions(env),
    uninstall: codexUninstallActions,
    state: (env) => hostWiringState(env, 'codex'),
    line: codexWiringLine,
  },
  // Codex skips a hook the user has not reviewed in /hooks.
  manualSteps: () => [CODEX_TRUST_NOTE],
}
