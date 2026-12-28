import { configurePgTypes } from '@utils/postgres-config.js'
import knex, { type Knex } from 'knex'
import { createMockLogger } from '../mocks/logger.js'

const TEMPLATE_DB = 'pulsarr_test_template'

function connect(url: string, database?: string): Knex {
  const target = new URL(url)
  if (database) target.pathname = `/${database}`
  return knex({
    client: 'pg',
    connection: target.href,
    migrations: { directory: './migrations/migrations' },
    pool: { min: 0, max: 5 },
  })
}

async function recreateDatabase(
  url: string,
  name: string,
  template?: string,
): Promise<void> {
  const admin = connect(url)
  try {
    await admin.raw('DROP DATABASE IF EXISTS ?? WITH (FORCE)', [name])
    await (template
      ? admin.raw('CREATE DATABASE ?? TEMPLATE ??', [name, template])
      : admin.raw('CREATE DATABASE ??', [name]))
  } finally {
    await admin.destroy()
  }
}

/** Builds the migrated database every worker database is copied from. */
export async function createPostgresTemplate(url: string): Promise<void> {
  await recreateDatabase(url, TEMPLATE_DB)
  const db = connect(url, TEMPLATE_DB)
  try {
    await db.migrate.latest()
  } finally {
    await db.destroy()
  }
}

/** A fresh migrated database, one per vitest worker so files can run in parallel. */
export async function createPostgresTestDb(url: string): Promise<Knex> {
  await configurePgTypes(createMockLogger())
  const name = `pulsarr_test_${process.env.VITEST_POOL_ID}`
  await recreateDatabase(url, name, TEMPLATE_DB)
  return connect(url, name)
}
