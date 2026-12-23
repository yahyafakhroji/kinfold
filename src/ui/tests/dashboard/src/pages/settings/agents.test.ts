import { expect, test } from 'bun:test'
import { cardLine, MODE_HELP, modeOf, settingsBodyFor } from '../../../../../dashboard/src/pages/settings/agents'

const form = { provider: 'claude-cli', model: ' haiku ', credentialRef: '', endpoint: '', enabled: true }

test('modeOf derives off from enabled, else the schedule', () => {
  expect(modeOf({ enabled: false, schedule: 'save' })).toBe('off')
  expect(modeOf({ enabled: true })).toBe('default')
  expect(modeOf({ enabled: true, schedule: 'save' })).toBe('save')
})

test('switching to off sends enabled false and leaves the schedule alone', () => {
  expect(settingsBodyFor(form, 'off')).toMatchObject({ enabled: false })
  expect(settingsBodyFor(form, 'off')).not.toHaveProperty('schedule')
})

test('default and save send enabled true with that schedule', () => {
  expect(settingsBodyFor(form, 'save')).toMatchObject({ model: 'haiku', enabled: true, schedule: 'save' })
  expect(settingsBodyFor(form, 'default')).toMatchObject({ enabled: true, schedule: 'default' })
})

test('the save help says when memories arrive, OpenCode included', () => {
  expect(MODE_HELP.save).toContain('about 30 minutes after you stop, for OpenCode')
})

test('a closed card names the mode, the service and the model', () => {
  expect(cardLine({ enabled: true, schedule: 'save', provider: 'claude-cli', model: 'haiku' })).toBe('Save · Claude Code CLI · haiku')
  expect(cardLine({ enabled: true, provider: 'openrouter', model: 'x' })).toBe('Default · OpenRouter · x')
  expect(cardLine({ enabled: false, schedule: 'save', provider: 'claude-cli', model: 'haiku' })).toBe('Capture only, no summaries')
})
