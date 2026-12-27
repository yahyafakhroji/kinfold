// The memories you write yourself: add one, correct one, take a correction
// back. A correction is a new memory that hides the old one, so nothing here
// destroys the old words. A pin puts a memory first in every session. On a central device these are done on the hub.

import { useMutation, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, useId, useState } from 'react'
import { api, errorText } from '../lib/api'
import { plural, visibleText } from '../lib/format'
import { recordsRemoved, useFacets, useHubOnly } from '../lib/queries'
import { Button } from './ui/button'
import { Select, TextArea } from './ui/input'
import { Notice } from './ui/notice'

/** As the daemon checks it (MAX_MEMORY_CHARS). */
const MAX_CHARS = 4_000

interface Saved {
  id: number
  hidden: number
}

const HubNote = ({ hub }: { hub: string | null }) => <p className="mt-1 text-xs text-muted">This device uses memory kept on {hub}. Change it there, in that computer's dashboard.</p>

const hiddenNote = (hidden: number): string => `${plural(hidden, 'secret', 'secrets')} in the text ${hidden === 1 ? 'was' : 'were'} hidden before it was saved.`

function Editor({ label, initial, action, pending, failed, onSave, onCancel, children }: {
  label: string; initial: string; action: string; pending: boolean; failed: Error | null; onSave: (text: string) => void; onCancel: () => void; children?: React.ReactNode
}) {
  const id = useId()
  const [text, setText] = useState(initial)
  const submit = (event: FormEvent): void => {
    event.preventDefault()
    onSave(text.trim())
  }
  return (
    <form onSubmit={submit} className="space-y-3">
      {children}
      <div>
        <label htmlFor={id} className="mb-1 block text-xs font-medium text-muted">{label}</label>
        <TextArea id={id} rows={3} maxLength={MAX_CHARS} value={text} autoFocus onChange={(event) => setText(event.target.value)} />
      </div>
      {failed !== null ? <Notice tone="bad">{errorText(failed)}</Notice> : null}
      <div className="flex gap-2">
        <Button type="submit" variant="primary" size="sm" disabled={pending || text.trim() === '' || text.trim() === initial}>{action}</Button>
        <Button size="sm" onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  )
}

/** `project` is the one the list is filtered to, offered first. */
export function AddMemory({ project, onSaved }: { project: string | undefined; onSaved: (id: number) => void }) {
  const { hubOnly, hub } = useHubOnly()
  const client = useQueryClient()
  const projects = useFacets().data?.projects ?? []
  const selectId = useId()
  const [open, setOpen] = useState(false)
  const [picked, setPicked] = useState<string | null>(null)
  const chosen = picked ?? project ?? projects[0]?.value ?? ''
  const save = useMutation({
    mutationFn: (text: string) => api<Saved>('POST', '/data/memories', { text, project: chosen }),
    onSuccess: (saved) => {
      recordsRemoved(client)
      setOpen(false)
      onSaved(saved.id)
    },
  })
  if (hubOnly) return <div><Button variant="primary" disabled>Add a memory</Button><HubNote hub={hub} /></div>
  if (!open) {
    return (
      <div className="flex items-center gap-3">
        <p role="status" className="text-xs text-muted">{save.data !== undefined && save.data.hidden > 0 ? hiddenNote(save.data.hidden) : ''}</p>
        <Button variant="primary" disabled={chosen === ''} onClick={() => { save.reset(); setPicked(null); setOpen(true) }}>Add a memory</Button>
      </div>
    )
  }
  return (
    <section aria-label="Add a memory" className="w-full rounded-lg border border-border bg-surface p-4">
      <Editor label="What should agents know?" initial="" action="Save memory" pending={save.isPending} failed={save.error} onSave={(text) => save.mutate(text)} onCancel={() => setOpen(false)}>
        <div>
          <label htmlFor={selectId} className="mb-1 block text-xs font-medium text-muted">Project</label>
          <Select id={selectId} value={chosen} onChange={(event) => setPicked(event.target.value)}>
            {projects.map((entry) => <option key={entry.value} value={entry.value}>{visibleText(entry.label)}</option>)}
          </Select>
        </div>
      </Editor>
    </section>
  )
}

/** Starts from the memory's own words, since most corrections change a few of them. */
export function CorrectMemory({ id, text, onSaved }: { id: number; text: string; onSaved: (id: number) => void }) {
  const { hubOnly, hub } = useHubOnly()
  const client = useQueryClient()
  const [open, setOpen] = useState(false)
  const save = useMutation({ mutationFn: (next: string) => api<Saved>('POST', `/data/memories/${id}/correct`, { text: next }), onSuccess: () => recordsRemoved(client) })
  // Passed with the click, so it runs only while this memory is still the one shown.
  const correct = (next: string): void => save.mutate(next, { onSuccess: (saved) => onSaved(saved.id) })
  if (hubOnly) return <section aria-label="Correct"><Button size="sm" disabled>Correct this memory</Button><HubNote hub={hub} /></section>
  if (!open) return <section aria-label="Correct"><Button size="sm" onClick={() => setOpen(true)}>Correct this memory</Button></section>
  return (
    <section aria-label="Correct" className="space-y-2">
      <p>Agents get your version instead of this one. You can undo it.</p>
      <Editor label="What is true?" initial={text} action="Save correction" pending={save.isPending} failed={save.error} onSave={correct} onCancel={() => setOpen(false)} />
    </section>
  )
}

export function PinMemory({ id, pinned }: { id: number; pinned: boolean }) {
  const { hubOnly, hub } = useHubOnly()
  const client = useQueryClient()
  const change = useMutation({ mutationFn: () => api('POST', `/data/memories/${id}/${pinned ? 'unpin' : 'pin'}`, {}), onSuccess: () => recordsRemoved(client) })
  return (
    <section aria-label="Pin">
      <Button size="sm" disabled={hubOnly || change.isPending} onClick={() => change.mutate()}>{pinned ? 'Unpin' : 'Pin this memory'}</Button>
      {hubOnly ? <HubNote hub={hub} /> : <p className="mt-1 text-xs text-muted">{pinned ? 'Agents are given it first in every session of this project.' : 'Agents are then given it first in every session of this project, however old it is.'}</p>}
      {change.error !== null ? <Notice tone="bad" className="mt-2 whitespace-pre-line">{errorText(change.error)}</Notice> : null}
    </section>
  )
}

/** `id` is the corrected memory or the correction; either names it. */
export function UndoCorrection({ id, onUndone }: { id: number; onUndone: (restored: number) => void }) {
  const { hubOnly } = useHubOnly()
  const client = useQueryClient()
  const undo = useMutation({
    mutationFn: () => api<{ removed: number; restored: number }>('POST', `/data/memories/${id}/undo`, {}),
    onSuccess: ({ removed }) => {
      client.removeQueries({ queryKey: ['/memory/observations', removed] })
      recordsRemoved(client)
    },
  })
  return (
    <div className="mt-2">
      <Button size="sm" disabled={hubOnly || undo.isPending} onClick={() => undo.mutate(undefined, { onSuccess: ({ restored }) => onUndone(restored) })}>Undo the correction</Button>
      {undo.error !== null ? <Notice tone="bad" className="mt-2">{errorText(undo.error)}</Notice> : null}
    </div>
  )
}
