// What each prompt was given and missed, for tuning. Prompts kept aside are
// counted and never shown: a rule fitted to them could not be checked on them.

import { type EvalSet, splitPrompts } from './dataset'
import type { Answer } from './score'

export function showAnswers(set: EvalSet, answers: readonly Answer[]): string {
  const { tuning, aside } = splitPrompts(set.prompts)
  const titles = new Map(set.memories.map((memory) => [memory.ref, memory.title]))
  const texts = new Map(tuning.map((prompt) => [prompt.id, prompt.prompt]))
  const line = (mark: string, ref: string): string => `    ${mark} ${ref} ${titles.get(ref)}`
  const shown = answers.filter((answer) => texts.has(answer.id)).map((answer) => [
    `${answer.id}: ${texts.get(answer.id)}`,
    ...answer.given.map((ref) => line(answer.useful.includes(ref) ? 'useful' : 'other ', ref)),
    ...answer.useful.filter((ref) => !answer.given.includes(ref)).map((ref) => line('missed', ref)),
  ].join('\n'))
  return [...shown, `${aside.length} kept aside ${aside.length === 1 ? 'prompt is' : 'prompts are'} not shown`].join('\n')
}
