// Which finding to look at first. A rule that knows a provider's key format is
// nearly always right and the key may still work; a value next to a word like
// "token" is often a placeholder; long random-looking text is mostly hashes
// and ids. On one store with 4,243 pending findings the last two kinds were
// 4,098 of them, and hid the few real keys.

/** Every rule, most serious first (findings-store.test.ts fails on a rule left out). */
export const RULE_ORDER: readonly string[] = [
  'pem_private_key', 'aws_access_key', 'github_token', 'gitlab_token', 'anthropic_key', 'openai_key', 'openrouter_key',
  'google_api_key', 'stripe_key', 'slack_token', 'npm_token',
  'url_credentials', 'bearer_token', 'jwt', 'key_fragment',
  'keyed_value', 'keyed_value_rest', 'high_entropy',
]

/** Rules this build does not know (a newer build wrote them) go before the guesses. */
const UNKNOWN_RANK = RULE_ORDER.indexOf('keyed_value') - 0.5

export function ruleRank(rule: string): number {
  const index = RULE_ORDER.indexOf(rule)
  return index < 0 ? UNKNOWN_RANK : index
}

/** The same rank in SQL, for a column holding the rule; the names are the constants above, never input. */
export const ruleRankSql = (column: string): string =>
  `CASE ${column} ${RULE_ORDER.map((rule, index) => `WHEN '${rule}' THEN ${index}`).join(' ')} ELSE ${UNKNOWN_RANK} END`
