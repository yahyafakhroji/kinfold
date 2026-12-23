import { expect, test } from 'bun:test'
import type { Choice, SettingsView } from '../../../../../dashboard/src/pages/settings/warnings'
import { fakeDaemon, useDom } from '../../test/dom'

useDom()

const LOCAL = { provider: 'openai-compatible', model: 'qwen2.5:7b', credentialRef: null, endpoint: 'http://127.0.0.1:11434/v1' }
const MAIN = { provider: 'claude-cli', model: 'haiku', credentialRef: null, enabled: true, schedule: 'default' as const, source: 'host' as const }
const LINE = 'claude-cli is out of usage (rate_limited); Kinfold tries it again at 15:00. Until it answers, summaries go to Local model (Ollama) · qwen2.5:7b'
const LIMITED = { provider: 'claude-cli', errorClass: 'rate_limited', line: 'claude-cli failed 3 times' }
const CLEARED = 'The fallback was cleared: it used the same service as the main model.'
const WAIT = 'Wait for the reset'
const SECTION = 'When this model is out of usage'
const FREE = { provider: 'openrouter', model: 'g/x:free', credentialRef: null }
const SAME_SERVICE = 'the fallback uses the same service as the main model; pick another service, or none'

const view = (settings: Partial<Choice>, change: Partial<SettingsView> = {}): SettingsView => ({
  rows: [], effective: [{ host: 'claude-code', settings: { ...MAIN, ...settings } }], safety: [], probe: [], backoff: [], fallbacks: [], ...change,
})

async function open(answers: SettingsView | (() => SettingsView), refusal?: string) {
  const answer = typeof answers === 'function' ? answers : () => answers
  const { fireEvent, render, within } = await import('@testing-library/react/pure')
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const { AgentsSection } = await import('../../../../../dashboard/src/pages/settings/agents')
  const daemon = fakeDaemon({
    '/observer/settings': (init) => (init?.method !== 'PUT' ? { body: answer() } : refusal === undefined ? { body: { saved: {} } } : { status: 400, body: { error: refusal } }),
    '/observer/test': { body: { ok: true } },
    '/observer/recheck': { body: { cleared: 1 } },
    '/observer/models': { body: { ok: true, models: ['qwen2.5:7b'] } },
    '/central/status': { body: { role: 'local' } },
  })
  globalThis.fetch = daemon.fetch as typeof fetch
  const screen = render(<QueryClientProvider client={new QueryClient()}><AgentsSection /></QueryClientProvider>)
  const card = within((await screen.findByText('Claude Code')).closest('details')!)
  const pick = (label: string, value: string) => fireEvent.change(card.getByLabelText(label), { target: { value } })
  const sent = async (method: string, path: string): Promise<Record<string, unknown>> => {
    const { waitFor } = await import('@testing-library/react/pure')
    return waitFor(() => {
      const call = daemon.calls.find((entry) => entry.method === method && entry.path === path)
      if (call === undefined) throw new Error(`no ${method} ${path} yet`)
      return call.body as Record<string, unknown>
    })
  }
  const save = async (): Promise<Record<string, unknown>> => {
    const { waitFor } = await import('@testing-library/react/pure')
    const puts = () => daemon.calls.filter((entry) => entry.method === 'PUT')
    const before = puts().length
    fireEvent.click(await waitFor(() => {
      const button = card.getByRole('button', { name: 'Save' }) as HTMLButtonElement
      if (button.disabled) throw new Error('still saving')
      return button
    }))
    return waitFor(() => {
      const call = puts()[before]
      if (call === undefined) throw new Error('no PUT yet')
      return call.body as Record<string, unknown>
    })
  }
  return { card, pick, save, sent, click: (role: string, name: string) => fireEvent.click(card.getByRole(role, { name })) }
}

const selected = (element: HTMLElement): string => {
  const select = element as HTMLSelectElement
  return select.options[select.selectedIndex]?.textContent ?? ''
}

test('an agent without a fallback waits, and its main service cannot be the fallback', async () => {
  const { card, save } = await open(view({ provider: 'openrouter', model: 'a/b' }))
  expect(card.getByRole('group', { name: 'When this model is out of usage' })).toBeDefined()
  const service = card.getByLabelText('Fallback service') as HTMLSelectElement
  expect(selected(service)).toBe(WAIT)
  expect([...service.options].filter((option) => option.disabled).map((option) => option.value)).toEqual(['preset:openrouter-free', 'openrouter'])
  expect(card.queryByLabelText('Fallback model')).toBeNull()
  const body = await save()
  expect(body).toMatchObject({ host: 'claude-code', provider: 'openrouter' })
  expect(body).not.toHaveProperty('fallback')
})

test('a picked fallback gets its own fields, is tested as a main model and is saved', async () => {
  const { card, pick, save, sent, click } = await open(view({}))
  pick('Fallback service', 'openai-api')
  pick('Fallback model', 'gpt-6-luna')
  expect(card.getByLabelText('Fallback key name in the keychain')).toBeDefined()
  click('button', 'Test the fallback')
  const tested = await sent('POST', '/observer/test')
  expect(tested).toEqual({ host: 'claude-code', provider: 'openai-api', model: 'gpt-6-luna', credentialRef: null, enabled: true, schedule: 'default' })
  expect(await card.findByText('The model answered')).toBeDefined()
  expect(await save()).toMatchObject({ provider: 'claude-cli', fallback: { provider: 'openai-api', model: 'gpt-6-luna', credentialRef: null } })
})

test('moving the main model to the fallback\'s service clears the fallback, says so, and saves that even for Off', async () => {
  const { card, pick, save, click } = await open(view({ fallback: { provider: 'openrouter', model: 'g/x:free', credentialRef: null } }))
  expect(selected(card.getByLabelText('Fallback service'))).toBe('OpenRouter free model')
  pick('Model service', 'openrouter')
  expect(card.getByText(CLEARED)).toBeDefined()
  expect(selected(card.getByLabelText('Fallback service'))).toBe(WAIT)
  click('radio', 'Off')
  expect(card.queryByRole('group', { name: 'When this model is out of usage' })).toBeNull()
  expect(card.getByText(CLEARED)).toBeDefined()
  expect(await save()).toMatchObject({ enabled: false, fallback: null })
})

test('moving the main model to the Ollama service of its fallback says the fallback was cleared', async () => {
  const { card, pick, save } = await open(view({ fallback: LOCAL }))
  pick('Model service', 'preset:local-ollama')
  expect(card.getByText(CLEARED)).toBeDefined()
  expect(selected(card.getByLabelText('Fallback service'))).toBe(WAIT)
  expect(await save()).toMatchObject({ provider: 'openai-compatible', fallback: null })
})

test('a hosted fallback stays in sight, and can be removed, when the main model moves to this machine', async () => {
  const { card, pick, save } = await open(view({ fallback: FREE }))
  pick('Model service', 'preset:local-ollama')
  expect(card.getByRole('group', { name: SECTION })).toBeDefined()
  expect(selected(card.getByLabelText('Fallback service'))).toBe('OpenRouter free model')
  pick('Fallback service', 'wait')
  expect(card.getByRole('group', { name: SECTION })).toBeDefined()
  expect(await save()).toMatchObject({ provider: 'openai-compatible', fallback: null })
})

test('a main model on this machine names its saved fallback, and shows no section without one', async () => {
  const saved = await open(view({ ...LOCAL, fallback: FREE }))
  expect(saved.card.getByText(/falls back to OpenRouter free model · g\/x:free/)).toBeDefined()
  expect(saved.card.getByLabelText('Fallback service')).toBeDefined()
  const { cleanup } = await import('@testing-library/react/pure')
  cleanup()
  const none = await open(view(LOCAL))
  expect(none.card.queryByRole('group', { name: SECTION })).toBeNull()
})

test('an unusable saved fallback is shown and kept by another change, and Wait removes it', async () => {
  const problem = 'fallback: unknown observer provider in observer_settings (host)'
  const kept = await open(view({ fallbackProblem: problem }))
  expect(kept.card.getByRole('alert').textContent).toContain(problem)
  kept.pick('Model', 'sonnet')
  const body = await kept.save()
  expect(body).toMatchObject({ model: 'sonnet' })
  expect(body).not.toHaveProperty('fallback')
  const { cleanup } = await import('@testing-library/react/pure')
  cleanup()
  const removed = await open(view({ fallbackProblem: problem }))
  removed.pick('Fallback service', 'wait')
  expect(await removed.save()).toMatchObject({ fallback: null })
})

test('moving the main model to the service of an unusable saved fallback clears it', async () => {
  const row = { host: 'claude-code', ...MAIN, fallback: { provider: 'openrouter', model: '', credentialRef: null } }
  const { card, pick, save } = await open(view({ fallbackProblem: 'fallback: empty observer model in observer_settings (host)' }, { rows: [row] }))
  pick('Model service', 'openrouter')
  expect(card.getByText(CLEARED)).toBeDefined()
  expect(await save()).toMatchObject({ provider: 'openrouter', fallback: null })
})

test('an agent on its fallback shows a neutral notice in place of the failure', async () => {
  const { card } = await open(view({ fallback: LOCAL }, { backoff: [LIMITED], fallbacks: [{ host: 'claude-code', main: 'claude-cli', fallback: 'x', retryAt: 1, line: LINE }] }))
  expect(card.getByText('Using fallback')).toBeDefined()
  expect(card.getByText(LINE).getAttribute('role')).toBe('status')
  expect(card.queryByRole('alert')).toBeNull()
  expect(card.queryByText('Needs a look')).toBeNull()
})

test('an expired login still warns for an agent listed as on its fallback', async () => {
  const { card } = await open(view({ fallback: LOCAL }, { backoff: [{ ...LIMITED, errorClass: 'auth_expired' }], fallbacks: [{ host: 'claude-code', main: 'claude-cli', fallback: 'x', retryAt: 1, line: LINE }] }))
  expect(card.getByRole('alert').textContent).toContain('Summaries keep failing')
  expect(card.getByText('Needs a look')).toBeDefined()
})

test('a fallback CLI stopped by the safety check can be checked again from its section', async () => {
  const { card, click, sent } = await open(view({ fallback: { provider: 'codex-cli', model: 'gpt-5-mini', credentialRef: null } }, { safety: [{ provider: 'codex-cli', status: 'failed', errorClass: 'safety_check_failed' }] }))
  expect(card.getByText('Needs a look')).toBeDefined()
  const { within } = await import('@testing-library/react/pure')
  const section = within(card.getByRole('group', { name: 'When this model is out of usage' }))
  expect(section.getByRole('alert').textContent).toContain('failed Kinfold\'s safety check')
  click('button', 'Check again')
  expect(await sent('POST', '/observer/recheck')).toEqual({ provider: 'codex-cli' })
})

test('an older hub gets the page as before: no fallback section, none in the body', async () => {
  const { card, save } = await open(view({}, { fallbacks: undefined, backoff: [LIMITED] }))
  expect(card.queryByLabelText('Fallback service')).toBeNull()
  expect(card.getByRole('alert').textContent).toContain('Summaries keep failing')
  expect(await save()).not.toHaveProperty('fallback')
})

test('a main model on this machine shows a stopped or unusable fallback, and lets the person remove it', async () => {
  const stopped = await open(view({ ...LOCAL, fallback: { provider: 'codex-cli', model: 'gpt-5-mini', credentialRef: null } }, { safety: [{ provider: 'codex-cli', status: 'failed', errorClass: 'safety_check_failed' }] }))
  expect(stopped.card.getByText('Needs a look')).toBeDefined()
  expect(stopped.card.getByRole('button', { name: 'Check again' })).toBeDefined()
  const { cleanup } = await import('@testing-library/react/pure')
  cleanup()
  const blocked = await open(view({ ...LOCAL, fallbackProblem: SAME_SERVICE }))
  expect(blocked.card.getByText('Needs a look')).toBeDefined()
  blocked.pick('Fallback service', 'wait')
  expect(await blocked.save()).toMatchObject({ fallback: null })
})

test('a fallback added elsewhere while the page is open survives saves that did not change it', async () => {
  let answer = view({})
  const { card, click, save } = await open(() => answer)
  answer = view({ fallback: FREE })
  click('radio', 'Save')
  expect(await save()).not.toHaveProperty('fallback')
  // The refreshed answer re-seeds the untouched section.
  expect(await card.findByLabelText('Fallback model')).toBeDefined()
  expect(selected(card.getByLabelText('Fallback service'))).toBe('OpenRouter free model')
  click('radio', 'Default')
  expect(await save()).not.toHaveProperty('fallback')
})

test('an unusable fallback that a main change made usable survives the next save', async () => {
  let answer = view({ provider: 'openrouter', model: 'a/b', fallbackProblem: SAME_SERVICE }, { rows: [{ host: 'claude-code', ...MAIN, provider: 'openrouter', model: 'a/b', fallback: FREE }] })
  const { card, pick, save } = await open(() => answer)
  pick('Model service', 'claude-cli')
  answer = view({ fallback: FREE })
  expect(await save()).not.toHaveProperty('fallback')
  await card.findByLabelText('Fallback model')
  pick('Model', 'sonnet')
  expect(await save()).not.toHaveProperty('fallback')
})

test('a saved change is no longer a change: the next save leaves the fallback alone', async () => {
  let answer = view({ fallback: FREE })
  const { card, pick, save } = await open(() => answer)
  pick('Fallback service', 'wait')
  answer = view({ fallback: LOCAL })
  expect(await save()).toMatchObject({ fallback: null })
  await card.findByLabelText('Fallback model')
  expect(selected(card.getByLabelText('Fallback service'))).toBe('Local model (Ollama)')
  expect(await save()).not.toHaveProperty('fallback')
})

test('a refusal over a fallback the page did not know about is shown', async () => {
  const { card, pick, save } = await open(view({}), SAME_SERVICE)
  pick('Model service', 'openai-api')
  expect(await save()).not.toHaveProperty('fallback')
  expect(await card.findByText(SAME_SERVICE)).toBeDefined()
})

test('an agent on the default leaves its inherited fallback to the daemon, unless the main change dropped it', async () => {
  const kept = await open(view({ source: 'default-row', fallback: FREE }))
  kept.click('radio', 'Off')
  expect(await kept.save()).not.toHaveProperty('fallback')
  const { cleanup } = await import('@testing-library/react/pure')
  cleanup()
  const dropped = await open(view({ source: 'default-row', fallback: FREE }))
  dropped.pick('Model service', 'openrouter')
  dropped.click('radio', 'Off')
  expect(await dropped.save()).toMatchObject({ enabled: false, fallback: null })
})

test('trying the fallback\'s service for the main model and going back keeps the fallback', async () => {
  const { card, pick, save } = await open(view({ fallback: FREE }))
  pick('Model service', 'openrouter')
  expect(card.getByText(CLEARED)).toBeDefined()
  pick('Model service', 'claude-cli')
  expect(card.queryByText(CLEARED)).toBeNull()
  expect(selected(card.getByLabelText('Fallback service'))).toBe('OpenRouter free model')
  expect(await save()).not.toHaveProperty('fallback')
})

test('a fallback picked before switching to Off is saved with it', async () => {
  const { pick, save, click } = await open(view({}))
  pick('Fallback service', 'openai-api')
  pick('Fallback model', 'gpt-6-luna')
  click('radio', 'Off')
  expect(await save()).toMatchObject({ enabled: false, fallback: { provider: 'openai-api', model: 'gpt-6-luna' } })
})

test('an unfinished fallback left out of a save is said so and stays on the page', async () => {
  const { card, pick, save, click } = await open(view({}))
  pick('Fallback service', 'openai-api')
  pick('Fallback model', '')
  click('radio', 'Off')
  expect(await save()).not.toHaveProperty('fallback')
  expect(await card.findByText('Saved, without your unfinished change to the fallback. To finish it, choose Default or Save.')).toBeDefined()
  click('radio', 'Default')
  expect(selected(card.getByLabelText('Fallback service'))).toBe('OpenAI API')
})

test('a main model changed elsewhere is not overwritten by a save that changed only the mode', async () => {
  let answer = view({})
  const { card, click, save } = await open(() => answer)
  answer = view({ model: 'sonnet' })
  click('radio', 'Save')
  await save()
  await card.findByDisplayValue('sonnet')
  answer = view({ model: 'sonnet', schedule: 'save' })
  click('radio', 'Default')
  expect(await save()).toMatchObject({ model: 'sonnet', schedule: 'default' })
})

test('a refresh does not undo a main model the person is changing', async () => {
  let answer = view({ fallback: FREE }, { safety: [{ provider: 'openrouter', status: 'failed', errorClass: 'timeout' }] })
  const { card, pick, click, sent } = await open(() => answer)
  pick('Model', 'opus')
  answer = view({ model: 'sonnet', fallback: LOCAL })
  click('button', 'Check again')
  await sent('POST', '/observer/recheck')
  await card.findByDisplayValue('qwen2.5:7b')
  expect((card.getByLabelText('Model') as HTMLInputElement).value).toBe('opus')
})

test('a failed check of a version no longer in use stops nothing, and one cut short says Kinfold tries again', async () => {
  const codex = { provider: 'codex-cli', model: 'gpt-5-mini', credentialRef: null }
  const old = await open(view(codex, { safety: [{ provider: 'codex-cli', status: 'failed', errorClass: 'tool_attempt', checkedAt: 1 }, { provider: 'codex-cli', status: 'passed', errorClass: null, checkedAt: 2 }] }))
  expect(old.card.queryByRole('alert')).toBeNull()
  const { cleanup } = await import('@testing-library/react/pure')
  cleanup()
  const cut = await open(view(codex, { probe: [{ provider: 'codex-cli', errorClass: 'timeout' }] }))
  expect(cut.card.getByRole('alert').textContent).toContain('check of this tool did not finish')
  expect(cut.card.getByRole('alert').textContent).not.toContain('could not start this tool')
})

test('the address help does not offer an empty address the daemon refuses', async () => {
  const { card } = await open(view({ provider: 'qwen-api', model: 'qwen3.8-flash', endpoint: 'https://example.com/v1' }))
  expect(card.queryByText(/service's address\. Leave it empty/)).toBeNull()
  expect(card.getByText(/This service needs one/)).toBeDefined()
})
