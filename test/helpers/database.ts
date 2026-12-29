import type { Knex } from 'knex'
import { createInMemoryDb } from './migration-db.js'
import { createPostgresTestDb } from './postgres-db.js'

// Use globalThis to ensure connection is shared across module instances
// (vitest may load this module multiple times with different identities)
declare global {
  var __testDbConnection: Knex | null
}
globalThis.__testDbConnection ??= null

export function isPostgresTest(): boolean {
  return process.env.TEST_POSTGRES_URL !== undefined
}

/** Uses in-memory SQLite, or Postgres when TEST_POSTGRES_URL is set. */
export async function initializeTestDatabase(): Promise<Knex> {
  if (globalThis.__testDbConnection) {
    return globalThis.__testDbConnection
  }

  const postgresUrl = process.env.TEST_POSTGRES_URL
  if (postgresUrl !== undefined) {
    globalThis.__testDbConnection = await createPostgresTestDb(postgresUrl)
  } else {
    globalThis.__testDbConnection = createInMemoryDb()
    await globalThis.__testDbConnection.migrate.latest()
  }

  return globalThis.__testDbConnection
}

/** Throws if the database has not been initialized. */
export function getTestDatabase(): Knex {
  if (!globalThis.__testDbConnection) {
    throw new Error('Database connection not initialized')
  }
  return globalThis.__testDbConnection
}

/** Empties every table except the migration ones. Call it in beforeEach. */
export async function resetDatabase(): Promise<void> {
  if (!globalThis.__testDbConnection) {
    throw new Error('Database connection not initialized')
  }

  if (isPostgresTest()) {
    const tables: string[] = await globalThis
      .__testDbConnection('pg_tables')
      .where('schemaname', 'public')
      .whereNot('tablename', 'like', 'knex_%')
      .pluck('tablename')
    await globalThis.__testDbConnection.raw(
      `TRUNCATE ${tables.map(() => '??').join(', ')} RESTART IDENTITY CASCADE`,
      tables,
    )
    return
  }

  // Rollback any in-flight transaction from a failed test
  await globalThis.__testDbConnection.raw('ROLLBACK').catch(() => {})

  await globalThis.__testDbConnection.raw('PRAGMA foreign_keys = OFF')

  const rows = await globalThis
    .__testDbConnection('sqlite_master')
    .select<{ name: string }[]>('name')
    .where('type', 'table')
    .whereNot('name', 'like', 'knex_%')
    .whereNot('name', 'like', 'sqlite_%')

  for (const { name } of rows) {
    await globalThis.__testDbConnection(name).del()
  }

  // sqlite_sequence does not exist until the first autoincrement write
  await globalThis.__testDbConnection
    .raw('DELETE FROM sqlite_sequence')
    .catch(() => {})

  await globalThis.__testDbConnection.raw('PRAGMA foreign_keys = ON')
}

/** Moves a table's next generated id past rows inserted with explicit ids. */
export async function setLastId(
  db: Knex,
  table: string,
  lastId: number,
): Promise<void> {
  if (isPostgresTest()) {
    await db.raw(`SELECT setval(pg_get_serial_sequence(?, 'id'), ?)`, [
      table,
      lastId,
    ])
    return
  }
  await db.raw(
    'INSERT OR REPLACE INTO sqlite_sequence (name, seq) VALUES (?, ?)',
    [table, lastId],
  )
}

/** Runs `work` with foreign keys off, for tests that need orphaned rows. */
export async function withoutForeignKeys(
  db: Knex,
  work: (db: Knex) => Promise<void>,
): Promise<void> {
  if (isPostgresTest()) {
    await db.transaction(async (trx) => {
      await trx.raw('SET LOCAL session_replication_role = replica')
      await work(trx)
    })
    return
  }
  await db.raw('PRAGMA foreign_keys = OFF')
  await work(db)
  await db.raw('PRAGMA foreign_keys = ON')
}

/** Call it in global teardown. */
export async function cleanupTestDatabase(): Promise<void> {
  if (globalThis.__testDbConnection) {
    await globalThis.__testDbConnection.destroy()
    globalThis.__testDbConnection = null
  }
}
