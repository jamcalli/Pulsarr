import type { FastifyBaseLogger } from 'fastify'
import type { types as PgTypes } from 'pg'

let pgTypesConfigured = false

function timestamptzToIso(str: string): string {
  // Postgres shortens whole-hour offsets to "-08", which ISO 8601 parsing rejects
  const date = new Date(str.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00'))
  // Postgres allows values Date cannot hold, such as "infinity"
  return Number.isNaN(date.getTime()) ? str : date.toISOString()
}

/** Makes Postgres return dates, times and JSON as the strings SQLite returns. Never throws, only logs a warning. */
export async function configurePgTypes(log: FastifyBaseLogger): Promise<void> {
  if (pgTypesConfigured) return

  try {
    const pg = await import('pg')
    const types = pg.default.types

    if (types && typeof types === 'object' && 'setTypeParser' in types) {
      const typesParser = types as typeof PgTypes

      typesParser.setTypeParser(1082, (str: string) => str) // date
      typesParser.setTypeParser(1114, (str: string) => str) // timestamp without timezone
      typesParser.setTypeParser(1184, timestamptzToIso) // timestamp with timezone
      typesParser.setTypeParser(1083, (str: string) => str) // time without timezone
      typesParser.setTypeParser(1266, (str: string) => str) // time with timezone

      typesParser.setTypeParser(114, (str: string) => str) // json
      typesParser.setTypeParser(3802, (str: string) => str) // jsonb

      pgTypesConfigured = true
      log.debug('PostgreSQL type parsers configured successfully')
    } else {
      log.warn('PostgreSQL types.setTypeParser not available')
    }
  } catch (error) {
    log.warn({ error }, 'Failed to configure PostgreSQL type parsers')
  }
}
