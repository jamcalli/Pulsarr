import { createPostgresTemplate } from '../helpers/postgres-db.js'

export async function setup(): Promise<void> {
  process.env.NODE_ENV = 'test'
  process.env.logLevel = 'silent'
  process.env.port = '3004'
  process.env.dbType = 'sqlite'
  process.env.DOTENV_CONFIG_QUIET = 'true'

  const postgresUrl = process.env.TEST_POSTGRES_URL
  if (postgresUrl !== undefined) {
    process.env.dbType = 'postgres'
    // Keeps a developer .env from pointing any test at a real database
    process.env.dbConnectionString = postgresUrl
    await createPostgresTemplate(postgresUrl)
  }
}

export async function teardown(): Promise<void> {
  try {
    const { cleanupTestDatabase } = await import('../helpers/database.js')
    await cleanupTestDatabase()
  } catch (error) {
    console.error('Failed to cleanup test database:', error)
  }
}
