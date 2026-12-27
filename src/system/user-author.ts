// Memories a person writes themselves (`kinfold remember`, `kinfold correct`,
// the dashboard) sit in the same table as the agents'. Their host is this name
// and they have no session, which no captured memory lacks. An event from an
// agent that calls itself "user" is refused (contract/event.ts), so an agent
// cannot pass for the person.

export const USER_HOST = 'user'

/** Whether the row under `alias` in observations was written by the user, in SQL. */
export const writtenByUserSql = (alias: string): string => `(${alias}.host = '${USER_HOST}' AND ${alias}.session_id IS NULL)`
