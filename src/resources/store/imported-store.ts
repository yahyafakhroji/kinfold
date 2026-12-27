// The record of what an import wrote (imported_rows, schema v23): one row per
// source row, naming the Kinfold row it became. A NULL row_id is a row that
// was written and has been deleted since, by a person or by retention. A
// summary or prompt Kinfold itself writes to after the import (a new revision,
// a reply, a summary of its own) loses its record there and then, by trigger:
// it is Kinfold's from that moment, and an undo leaves it.

import type { Database } from '../sqlite/types'

export type ImportedKind = 'project' | 'session' | 'prompt' | 'observation' | 'summary'

/** `new`: never written; `gone`: written once and deleted since; else the row it became. */
export type ImportedRow = { state: 'new' } | { state: 'gone' } | { state: 'here'; rowId: number }

export function importedRow(db: Database, source: string, kind: ImportedKind, sourceId: string): ImportedRow {
  const row = db.query<{ rowId: number | null }, [string, string, string]>(
    'SELECT row_id AS rowId FROM imported_rows WHERE source = ? AND kind = ? AND source_id = ?',
  ).get(source, kind, sourceId)
  if (row === null) return { state: 'new' }
  return row.rowId === null ? { state: 'gone' } : { state: 'here', rowId: row.rowId }
}

export function recordImported(db: Database, source: string, kind: ImportedKind, sourceId: string, rowId: number | null): void {
  db.query('INSERT INTO imported_rows (source, kind, source_id, row_id) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING').run(source, kind, sourceId, rowId)
}

/** Rows of one kind that are still in the store. */
export function countImportedRows(db: Database, source: string, kind: ImportedKind): number {
  return db.query<{ n: number }, [string, string]>('SELECT count(*) AS n FROM imported_rows WHERE source = ? AND kind = ? AND row_id IS NOT NULL').get(source, kind)?.n ?? 0
}

export function forgetImported(db: Database, source: string): void {
  db.query('DELETE FROM imported_rows WHERE source = ?').run(source)
}

/** Whether a session holds memory no import wrote, or captured events the observer has yet to turn into some. */
export function hasOwnMemory(db: Database, sessionId: number): boolean {
  const foreign = (table: string, kind: ImportedKind): string =>
    `EXISTS (SELECT 1 FROM ${table} t WHERE t.session_id = $id AND NOT EXISTS (SELECT 1 FROM imported_rows i WHERE i.kind = '${kind}' AND i.row_id = t.id))`
  return db.query<{ own: number }, { id: number }>(
    `SELECT ${foreign('observations', 'observation')} OR ${foreign('summaries', 'summary')}
       OR EXISTS (SELECT 1 FROM events e WHERE e.session_id = $id AND e.observer_state IN ('pending', 'processing')) AS own`,
  ).get({ id: sessionId })?.own === 1
}
