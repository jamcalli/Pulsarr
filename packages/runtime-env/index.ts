import fs from 'node:fs'
import { dirname, resolve } from 'node:path'
import { parseEnv } from 'node:util'

export const POSTGRES_DEFAULTS = {
  host: 'localhost',
  port: 5432,
  user: 'postgres',
  password: 'pulsarrpostgrespw',
  database: 'pulsarr',
}

// A compiled executable keeps its modules in a read-only virtual filesystem, so the root is the folder holding the binary
const isCompiled = /^(\/\$bunfs\/|[A-Za-z]:\\~BUN\\)/.test(import.meta.dirname)

// Installs always place this file at node_modules/pulsarr-runtime-env, two folders below the root
export const projectRoot = isCompiled
  ? dirname(process.execPath)
  : resolve(import.meta.dirname, '..', '..')

/** Null means Linux or Docker without a dataDir, where callers use paths under the project root. */
export function resolveDataDir(): string | null {
  if (process.env.dataDir) {
    return process.env.dataDir
  }

  if (process.platform === 'win32') {
    const programData = process.env.PROGRAMDATA || process.env.ALLUSERSPROFILE
    if (programData) {
      return resolve(programData, 'Pulsarr')
    }
  }

  if (process.platform === 'darwin') {
    const home = process.env.HOME
    if (home) {
      return resolve(home, '.config', 'Pulsarr')
    }
  }

  return null
}

export function resolveDbPath(): string {
  const dataDir = resolveDataDir()
  return dataDir ? resolve(dataDir, 'db') : resolve(projectRoot, 'data', 'db')
}

export function resolveLogPath(): string {
  const dataDir = resolveDataDir()
  return dataDir
    ? resolve(dataDir, 'logs')
    : resolve(projectRoot, 'data', 'logs')
}

export function resolveEnvPath(): string {
  const dataDir = resolveDataDir()
  return dataDir ? resolve(dataDir, '.env') : resolve(projectRoot, '.env')
}

/** Variables already in the environment win over the file. */
export function loadEnvFile(): void {
  const envPath = resolveEnvPath()
  if (!fs.existsSync(envPath)) return
  const parsed = parseEnv(fs.readFileSync(envPath, 'utf-8'))
  for (const [key, value] of Object.entries(parsed)) {
    process.env[key] ??= value
  }
}
