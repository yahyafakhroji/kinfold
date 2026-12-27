// claude-mem's observation types onto Kinfold's seven. claude-mem has about
// 300 distinct values, some of them model output that leaked into the field;
// anything not named here is a discovery.

import { OBSERVATION_TYPES, type ObservationType } from '../observer/types'

const ALIASES: Readonly<Record<string, ObservationType>> = {
  bug: 'problem',
  'bug-found': 'problem',
  bug_found: 'problem',
  'root-cause': 'problem',
  root_cause: 'problem',
  gotcha: 'problem',
  security_alert: 'problem',
  security_note: 'problem',
  sensitive: 'problem',
  'problem-solution': 'problem',
  fix: 'bugfix',
  'fix-applied': 'bugfix',
  fix_applied: 'bugfix',
  'bug-fix': 'bugfix',
  milestone: 'change',
  'code-change': 'change',
  code_change: 'change',
}

export function mapType(type: string): ObservationType {
  if ((OBSERVATION_TYPES as readonly string[]).includes(type)) return type as ObservationType
  return ALIASES[type] ?? 'discovery'
}
