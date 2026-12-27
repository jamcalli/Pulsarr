import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

// A compiled executable keeps its modules in a read-only virtual filesystem, so the root is the folder holding the binary
const isCompiled = /^(\/\$bunfs\/|[A-Za-z]:\\~BUN\\)/.test(__dirname)

export const projectRoot = isCompiled
  ? dirname(process.execPath)
  : resolve(__dirname, '..', '..')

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
