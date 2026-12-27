// The switch that stops saving and recall on this computer, and when it starts
// again by itself. The same pause as `kinfold pause`, so the page asks again
// when you come back to it and now and then: a terminal may have changed it,
// or its time may be up.

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api, errorText, get } from '../lib/api'
import { when } from '../lib/format'
import { Select } from './ui/input'
import { Switch } from './ui/switch'

interface Pause {
  paused: boolean
  until: number | null
}

const PATH = '/data/pause'
const REFRESH_MS = 5_000
const LENGTHS: readonly (readonly [minutes: number, label: string])[] = [[60, 'In 1 hour'], [240, 'In 4 hours'], [1_440, 'In 24 hours']]
const NO_END = 'none'
const SET = 'set'

export function usePause() {
  return useQuery({ queryKey: [PATH], queryFn: () => get<Pause>(PATH), refetchInterval: REFRESH_MS, refetchOnMount: 'always', refetchOnWindowFocus: 'always' })
}

export function PauseMemory() {
  const client = useQueryClient()
  const pause = usePause().data
  const save = useMutation({
    mutationFn: (change: { paused: boolean; minutes?: number }) => api<Pause>('PUT', PATH, change),
    onSuccess: (next) => client.setQueryData([PATH], next),
  })
  if (pause === undefined) return null
  return (
    <div className="mt-4 rounded-xl border border-border bg-surface p-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <label htmlFor="save-and-recall" className="text-sm font-medium">Save and recall on this computer</label>
          <p id="save-and-recall-help" className="mt-0.5 text-xs leading-relaxed text-muted">
            {pause.paused
              ? 'Agents save nothing and are given nothing. What you do now is never saved, even after you turn this back on. Agents can still search when you ask them to.'
              : 'Turn this off to work without Kinfold for a while. What you do meanwhile is never saved.'}
          </p>
        </div>
        <Switch id="save-and-recall" aria-describedby="save-and-recall-help" checked={!pause.paused} disabled={save.isPending} onCheckedChange={(on) => save.mutate({ paused: !on })} />
      </div>
      {pause.paused ? (
        <div className="mt-3 flex flex-wrap items-center gap-3 text-sm">
          <label htmlFor="start-again" className="text-muted">Start again</label>
          <Select
            id="start-again"
            value={pause.until === null ? NO_END : SET}
            disabled={save.isPending}
            onChange={(event) => save.mutate(event.target.value === NO_END ? { paused: true } : { paused: true, minutes: Number(event.target.value) })}
          >
            {pause.until !== null ? <option value={SET}>{when(pause.until)}</option> : null}
            <option value={NO_END}>When I turn it on</option>
            {LENGTHS.map(([minutes, label]) => <option key={minutes} value={minutes}>{label}</option>)}
          </Select>
        </div>
      ) : null}
      {save.isError ? <p className="mt-2 text-sm text-bad">{errorText(save.error)}</p> : null}
    </div>
  )
}
