import fs from 'node:fs'
import { dirname, resolve } from 'node:path'
import { parseEnv } from 'node:util'
import Database from 'better-sqlite3'
import type { Knex } from 'knex'

// A compiled executable keeps its modules in a read-only virtual filesystem, so the root is the folder holding the binary
const isCompiled = /^(\/\$bunfs\/|[A-Za-z]:\\~BUN\\)/.test(import.meta.dirname)
const projectRoot = isCompiled
  ? dirname(process.execPath)
  : resolve(import.meta.dirname, '..')

// Keep in step with src/utils/data-dir.ts, which migrations cannot import
function resolveDataDir(): string | null {
  if (process.env.dataDir) return process.env.dataDir
  if (process.platform === 'win32') {
    const programData = process.env.PROGRAMDATA || process.env.ALLUSERSPROFILE
    if (programData) return resolve(programData, 'Pulsarr')
  }
  if (process.platform === 'darwin') {
    const home = process.env.HOME
    if (home) return resolve(home, '.config', 'Pulsarr')
  }
  return null
}

function resolveDbDir(): string {
  const dir = resolveDataDir()
  return dir ? resolve(dir, 'db') : resolve(projectRoot, 'data', 'db')
}

export function resolveBackupDir(): string {
  const dir = resolveDataDir()
  return dir ? resolve(dir, 'backups') : resolve(projectRoot, 'data', 'backups')
}

// Read before the .env file loads, so a dataDir set only there never triggers the installer recovery
const installerDataDir = resolveDataDir()

const envFilePath = resolve(installerDataDir ?? projectRoot, '.env')
if (fs.existsSync(envFilePath)) {
  const parsed = parseEnv(fs.readFileSync(envFilePath, 'utf-8'))
  for (const [key, value] of Object.entries(parsed)) {
    process.env[key] ??= value
  }
}

const isPostgres = (process.env.dbType || 'sqlite') === 'postgres'

const SQLITE_SUFFIXES = ['', '-wal', '-shm', '-journal']

// A rename across filesystems fails with EXDEV, so fall back to copy and delete
function moveFile(src: string, dst: string): void {
  try {
    fs.renameSync(src, dst)
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'EXDEV') {
      fs.copyFileSync(src, dst)
      fs.unlinkSync(src)
    } else {
      throw err
    }
  }
}

function moveSqliteFiles(fromDir: string, toDir: string): void {
  for (const suffix of SQLITE_SUFFIXES) {
    const src = resolve(fromDir, `pulsarr.db${suffix}`)
    if (fs.existsSync(src)) {
      moveFile(src, resolve(toDir, `pulsarr.db${suffix}`))
    }
  }
}

/** Renames the SQLite files in `dir` to a new timestamped backup name and returns it, never overwriting an earlier backup. */
function backupSqliteFiles(dir: string): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)
  const taken = (name: string) =>
    SQLITE_SUFFIXES.some((suffix) => fs.existsSync(resolve(dir, name + suffix)))
  let name = `pulsarr.db.bak-${stamp}`
  let attempt = 1
  while (taken(name)) {
    name = `pulsarr.db.bak-${stamp}-${attempt++}`
  }
  for (const suffix of SQLITE_SUFFIXES) {
    const src = resolve(dir, `pulsarr.db${suffix}`)
    if (fs.existsSync(src)) {
      moveFile(src, resolve(dir, `${name}${suffix}`))
    }
  }
  return name
}

interface DbRichness {
  isReady: boolean
  userCount: number
}

// Only call on a file that exists, because the Bun sqlite shim ignores fileMustExist and creates an empty one
function queryDbRichness(dbPath: string): DbRichness | null {
  try {
    const db = new Database(dbPath, { readonly: true })
    try {
      const columns = db
        .prepare("SELECT name FROM pragma_table_info('configs')")
        .all() as { name: string }[]
      // SQLite reads a double-quoted unknown column as a string literal, so pick the column that exists
      const readyExpr = columns.some((column) => column.name === 'settings')
        ? "json_extract(settings, '$._isReady')"
        : '_isReady'
      const configRow = db
        .prepare(`SELECT ${readyExpr} AS isReady FROM configs WHERE id = 1`)
        .get() as { isReady: number | boolean | null } | undefined
      const countRow = db
        .prepare('SELECT COUNT(*) as count FROM users WHERE id != 0')
        .get() as { count: number } | undefined
      return {
        isReady: Boolean(configRow?.isReady),
        userCount: countRow?.count ?? 0,
      }
    } finally {
      db.close()
    }
  } catch {
    return null
  }
}

const isFresh = (info: DbRichness | null) =>
  info !== null && !info.isReady && info.userCount === 0
const hasData = (info: DbRichness | null) =>
  info !== null && (info.isReady || info.userCount > 0)

// An installer once started the service before dataDir was set, so a database can sit under the project root instead
function recoverMisplacedDatabase(
  resolvedDataDir: string,
  correctDbDir: string,
): void {
  const markerPath = resolve(resolvedDataDir, '.db-path-migrated')
  if (fs.existsSync(markerPath)) return

  const altDbDir = resolve(projectRoot, 'data', 'db')
  if (resolve(correctDbDir) === resolve(altDbDir)) {
    writeMarker(markerPath)
    return
  }

  const correctDb = resolve(correctDbDir, 'pulsarr.db')
  const altDb = resolve(altDbDir, 'pulsarr.db')
  const correctExists = fs.existsSync(correctDb)
  const altExists = fs.existsSync(altDb)

  if (!correctExists && altExists) {
    fs.mkdirSync(correctDbDir, { recursive: true })
    moveSqliteFiles(altDbDir, correctDbDir)
    console.log(
      `[DB Recovery] Moved database from ${altDbDir} to ${correctDbDir}`,
    )
  } else if (correctExists && altExists) {
    const correctInfo = queryDbRichness(correctDb)
    const altInfo = queryDbRichness(altDb)

    if (isFresh(correctInfo) && hasData(altInfo)) {
      const backup = backupSqliteFiles(correctDbDir)
      moveSqliteFiles(altDbDir, correctDbDir)
      console.log(
        `[DB Recovery] Replaced fresh database with recovered data from ${altDbDir}, fresh one kept as ${backup}`,
      )
    } else if (isFresh(altInfo) && hasData(correctInfo)) {
      const backup = backupSqliteFiles(altDbDir)
      console.log(
        `[DB Recovery] Moved unused database at ${altDbDir} to ${backup}`,
      )
    } else if (hasData(altInfo) && hasData(correctInfo)) {
      console.warn(
        `[DB Recovery] WARNING: Found databases at two locations:\n` +
          `  Current: ${correctDb}\n` +
          `  Old:     ${altDb}\n` +
          `  Both contain data. Please check which one you need and remove the other.`,
      )
    }
  }

  writeMarker(markerPath)
}

// A failed write is fine, the recovery check runs again on the next start
function writeMarker(markerPath: string): void {
  try {
    fs.mkdirSync(dirname(markerPath), { recursive: true })
    fs.writeFileSync(markerPath, new Date().toISOString(), 'utf-8')
  } catch {}
}

function ensureDbDirectory(): string {
  const dbDirectory = resolveDbDir()

  if (installerDataDir && !isPostgres) {
    try {
      recoverMisplacedDatabase(installerDataDir, dbDirectory)
    } catch (err) {
      console.warn('[DB Recovery] Recovery check failed, continuing:', err)
    }
  }

  try {
    fs.mkdirSync(dbDirectory, { recursive: true })
    return dbDirectory
  } catch (err) {
    console.error('Failed to create database directory:', err)
    process.exit(1)
  }
}

export const getPostgresConnection = () => {
  if (process.env.dbConnectionString) {
    return process.env.dbConnectionString
  }

  const port = Number.parseInt(process.env.dbPort || '5432', 10)
  if (Number.isNaN(port) || port < 1 || port > 65535) {
    throw new Error('Invalid database port number')
  }

  return {
    host: process.env.dbHost || 'localhost',
    port,
    user: process.env.dbUser || 'postgres',
    password: process.env.dbPassword || undefined,
    database: process.env.dbName || 'pulsarr',
  }
}

export const getSqliteConnection = () => ({
  filename: process.env.dbPath || resolve(ensureDbDirectory(), 'pulsarr.db'),
})

const config: Record<string, Knex.Config> = {
  development: {
    client: isPostgres ? 'pg' : 'better-sqlite3',
    connection: isPostgres ? getPostgresConnection() : getSqliteConnection(),
    useNullAsDefault: !isPostgres,
    migrations: {
      directory: resolve(import.meta.dirname, 'migrations'),
    },
    pool: isPostgres
      ? { min: 2, max: 10 }
      : {
          afterCreate: (conn: unknown, cb: () => void) => {
            const sqliteConn = conn as { exec: (sql: string) => void }
            sqliteConn.exec('PRAGMA journal_mode = WAL;')
            sqliteConn.exec('PRAGMA foreign_keys = ON;')
            cb()
          },
        },
  },
}

export default config
