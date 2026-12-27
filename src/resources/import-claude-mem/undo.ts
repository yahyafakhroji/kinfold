// `kinfold import claude-mem --undo`: removes what the import wrote, and only
// that, through the purge path, so the search index, the vectors, the links
// and the context packs follow. Memory Kinfold made since, in an imported
// session or project, stays, with the session and project that hold it.

import { type PurgeReport, purge } from '../data-control/purge'
import type { Database } from '../sqlite/types'
import { countImportedRows, forgetImported } from '../store/imported-store'
import { IMPORT_SOURCE } from './apply'
import type { CmCounts } from './read'

export function countImported(db: Database): CmCounts {
  return {
    sessions: countImportedRows(db, IMPORT_SOURCE, 'session'),
    prompts: countImportedRows(db, IMPORT_SOURCE, 'prompt'),
    observations: countImportedRows(db, IMPORT_SOURCE, 'observation'),
    summaries: countImportedRows(db, IMPORT_SOURCE, 'summary'),
  }
}

export function undoImport(db: Database, now: () => number): PurgeReport {
  const report = purge(db, { kind: 'import', source: IMPORT_SOURCE }, { dryRun: false, now })
  // Last: cut short before this, the next undo finds nothing left to remove and clears the record.
  forgetImported(db, IMPORT_SOURCE)
  return report
}
