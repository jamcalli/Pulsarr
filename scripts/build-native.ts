#!/usr/bin/env bun
/// <reference types="bun-types" />
// Builds the zip for the current platform only, because the compiler cannot cross-compile.
// Flags: --run starts the finished build, --skip-build reuses the binary in dist/

import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { resolve } from 'node:path'
import packageJson from '../package.json' with { type: 'json' }

const PROJECT_ROOT = resolve(import.meta.dirname, '..')
const BUILD_DIR = resolve(PROJECT_ROOT, 'native-build')

const WINSW_VERSION = '2.12.0'
const WINSW_URL = `https://github.com/winsw/winsw/releases/download/v${WINSW_VERSION}/WinSW-x64.exe`
// WinSW publishes no checksum file, so pin the known-good hash per version
const WINSW_SHA256 =
  '05b82d46ad331cc16bdc00de5c6332c1ef818df8ceefcd49c726553209b3a0da'

const ZIP_SUFFIXES: Record<string, string> = {
  'linux-x64': 'linux-x64',
  'linux-arm64': 'linux-arm64',
  'darwin-arm64': 'macos-arm64',
  'darwin-x64': 'macos-x64',
  'win32-x64': 'windows-x64',
}

// Updaters up to v1.2.0 reject a zip without these folders, so it carries them empty
const LEGACY_DIRS = ['dist', 'node_modules', 'migrations', 'packages']

const UNIX_START = `#!/bin/bash
set -euo pipefail
cd "$(dirname "\${BASH_SOURCE[0]}")"

# Clear what releases up to v1.2.0 leave behind. rmdir only removes empty folders.
rm -f bun bun.lock package.json 2>/dev/null || true
rmdir dist node_modules migrations packages 2>/dev/null || true

exec ./pulsarr "$@"
`

const UPDATE_UNIX = `#!/bin/bash
# Update a portable Pulsarr install from a downloaded release zip.
# Replaces only Pulsarr's own program files; your config and data are left alone.
#
# Usage: ./update.sh <path-to-new-release-zip>
set -euo pipefail

# The cp below overwrites this script mid-run. Bash reads the script from disk as
# it executes, so keep the whole body in a function (parsed up front) and exit on
# the last line before bash can read past it into the replacement.
main() {
  ZIP="\${1:-}"
  if [ -z "$ZIP" ] || [ ! -f "$ZIP" ]; then
    echo "Usage: ./update.sh <path-to-new-release-zip>"
    exit 1
  fi
  # Resolve the zip to an absolute path before cd so a relative arg keeps working.
  ZIP="$(cd "$(dirname "$ZIP")" && pwd)/$(basename "$ZIP")"

  cd "$(dirname "\${BASH_SOURCE[0]}")"
  INSTALL_DIR="$(pwd)"

  if ! command -v unzip >/dev/null 2>&1; then
    echo "unzip is required but was not found."
    exit 1
  fi

  TMP="$(mktemp -d)"
  trap 'rm -rf "$TMP"' EXIT

  echo "Extracting update..."
  unzip -q "$ZIP" -d "$TMP"

  # Release zips hold a single top-level pulsarr-vX.Y.Z-<platform>/ directory.
  NEW="$(find "$TMP" -mindepth 1 -maxdepth 1 -type d -name 'pulsarr-*' | head -1)" || true
  if [ -z "$NEW" ]; then NEW="$TMP"; fi

  if [ ! -f "$NEW/start.sh" ]; then
    echo "This does not look like a Pulsarr release zip (start.sh not found)."
    exit 1
  fi
  # Everything any release has shipped, so this also works across zip layouts.
  FILES="pulsarr bun bun.lock package.json"
  DIRS="dist node_modules migrations packages"
  # A release without the pulsarr program needs Bun and every folder to start.
  if [ ! -f "$NEW/pulsarr" ]; then
    for f in bun $DIRS; do
      if [ ! -e "$NEW/$f" ]; then
        echo "This release zip is incomplete. No changes were made."
        exit 1
      fi
    done
  fi

  echo "Replacing application files..."
  # Stage inside the install dir (same filesystem, so mv is a rename) before
  # deleting Pulsarr-owned files. Config and data are left in place.
  find "$INSTALL_DIR" -maxdepth 1 -name '.update-staging.*' -mmin +60 -exec rm -rf {} + 2>/dev/null || true
  STAGE="$(mktemp -d "$INSTALL_DIR/.update-staging.XXXXXX")" || { echo "Failed to create staging directory."; exit 1; }
  trap 'rm -rf "$TMP" "$STAGE"' EXIT
  if ! cp -a "$NEW/." "$STAGE/"; then
    echo "Copy failed. No changes were made to the installation."
    exit 1
  fi
  for f in $FILES; do rm -f "$INSTALL_DIR/$f"; done
  for d in $DIRS; do
    rmdir "$STAGE/$d" 2>/dev/null || true
    rm -rf "\${INSTALL_DIR:?}/$d"
    if [ -d "$STAGE/$d" ]; then mv "$STAGE/$d" "$INSTALL_DIR/$d"; fi
  done
  cp -a "$STAGE/." "$INSTALL_DIR/"
  rm -rf "$STAGE"
  chmod +x "$INSTALL_DIR/start.sh" "$INSTALL_DIR/pulsarr" "$INSTALL_DIR/bun" 2>/dev/null || true

  echo "Update complete. Start Pulsarr with ./start.sh (or restart your service)."
}

main "$@"; exit 0
`

const WINDOWS_START = `@echo off
cd /d "%~dp0"

rem Clear what releases up to v1.2.0 leave behind. rd without /s only removes empty folders.
del /q bun.exe bun.lock package.json 2>nul
for %%D in (dist node_modules migrations packages) do rd "%%D" 2>nul

.\\pulsarr.exe %*

echo.
echo Pulsarr has exited (code: %ERRORLEVEL%)
if not defined PULSARR_SERVICE pause
`

const UPDATE_WINDOWS = `@echo off
rem Delayed expansion would eat exclamation marks while the raw args are
rem parsed, so it stays off until the args are captured into variables.
setlocal disabledelayedexpansion

if "%~1"=="" (
  echo Usage: update.bat ^<path-to-new-release-zip^>
  exit /b 1
)
if not exist "%~1" (
  echo Zip not found: %~1
  exit /b 1
)

rem cmd reads this file from disk as it runs and the update replaces this folder,
rem so relaunch a copy from TEMP before touching anything here.
if defined PULSARR_UPDATE_STAGED goto :staged
set "STAGED=%TEMP%\\pulsarr-update-%RANDOM%%RANDOM%.bat"
copy /y "%~f0" "%STAGED%" >nul
set "PULSARR_UPDATE_STAGED=1"
call "%STAGED%" "%~dp0." "%~f1"
set "RC=%ERRORLEVEL%"
del "%STAGED%" >nul 2>&1
exit /b %RC%

:staged
set "INSTALL=%~1"
set "ZIP=%~2"
setlocal enabledelayedexpansion
if "!INSTALL:~-2!"=="\\." set "INSTALL=!INSTALL:~0,-2!"
if "!INSTALL:~-1!"=="\\" set "INSTALL=!INSTALL:~0,-1!"
set "STAGEDIR=%TEMP%\\pulsarr-new-%RANDOM%%RANDOM%"

echo Extracting update...
rem Pass paths to PowerShell via environment variables so quotes or apostrophes
rem in the path cannot break out of the command string.
set "PS_ZIP=!ZIP!"
set "PS_DEST=%STAGEDIR%"
powershell -NoProfile -Command "Expand-Archive -LiteralPath $env:PS_ZIP -DestinationPath $env:PS_DEST -Force"
if errorlevel 1 (
  echo Failed to extract zip.
  rd /s /q "%STAGEDIR%" 2>nul
  exit /b 1
)

set "NEW="
for /d %%D in ("%STAGEDIR%\\pulsarr-*") do set "NEW=%%D"
if not defined NEW set "NEW=%STAGEDIR%"

if not exist "!NEW!\\start.bat" (
  echo This does not look like a Pulsarr release zip.
  rd /s /q "%STAGEDIR%" 2>nul
  exit /b 1
)
rem A release without pulsarr.exe needs Bun and every folder to start.
if not exist "!NEW!\\pulsarr.exe" for %%F in (bun.exe dist node_modules migrations packages) do (
  if not exist "!NEW!\\%%F" (
    echo This release zip is incomplete. No changes were made.
    rd /s /q "%STAGEDIR%" 2>nul
    exit /b 1
  )
)

if exist "!INSTALL!\\pulsarr-service.exe" (
  echo Stopping Pulsarr service...
  "!INSTALL!\\pulsarr-service.exe" stop >nul 2>&1
  timeout /t 2 /nobreak >nul
)

echo Replacing application files...
rem Programs go first, so a running copy stops the update before anything changes.
rem del and rd exit 0 even when a locked file survives, so check each one is gone.
for %%F in (pulsarr.exe bun.exe) do (
  for /l %%I in (1,1,15) do if exist "!INSTALL!\\%%F" (
    del /f /q "!INSTALL!\\%%F" >nul 2>&1
    if exist "!INSTALL!\\%%F" ping -n 2 127.0.0.1 >nul
  )
  if exist "!INSTALL!\\%%F" (
    echo Failed to remove !INSTALL!\\%%F. Make sure Pulsarr is fully stopped and retry.
    rd /s /q "%STAGEDIR%" 2>nul
    exit /b 1
  )
)
for %%D in (dist node_modules migrations packages) do (
  rd "!NEW!\\%%D" 2>nul
  rd /s /q "!INSTALL!\\%%D" 2>nul
  if exist "!INSTALL!\\%%D" (
    echo Failed to remove !INSTALL!\\%%D. Make sure Pulsarr is fully stopped and retry.
    rd /s /q "%STAGEDIR%" 2>nul
    exit /b 1
  )
)
del /q "!INSTALL!\\bun.lock" "!INSTALL!\\package.json" 2>nul
rem /E copies without purging the rest.
robocopy "!NEW!" "!INSTALL!" /E /R:2 /W:2 /NFL /NDL /NJH /NJS /NP >nul
set "RC=!ERRORLEVEL!"
rd /s /q "%STAGEDIR%" 2>nul

if !RC! GEQ 8 (
  echo Update failed ^(robocopy code !RC!^). Make sure Pulsarr is fully stopped and retry.
  exit /b 1
)

echo Update complete.
echo Start Pulsarr with start.bat, or: pulsarr-service.exe start
exit /b 0
`

const WINSW_XML = `<service>
  <id>pulsarr</id>
  <name>Pulsarr</name>
  <description>Plex watchlist tracker and notification center</description>
  <executable>%BASE%\\start.bat</executable>
  <startmode>Automatic</startmode>
  <logpath>%BASE%\\data\\logs</logpath>
  <log mode="none"/>
  <stopparentprocessfirst>true</stopparentprocessfirst>
  <env name="PULSARR_SERVICE" value="1"/>
  <onfailure action="restart" delay="10 sec"/>
  <onfailure action="restart" delay="30 sec"/>
  <resetfailure>1 hour</resetfailure>
</service>
`

const INSTALL_SERVICE_BAT = `@echo off
cd /d "%~dp0"

sc query pulsarr >nul 2>&1
if %ERRORLEVEL% EQU 0 (
    echo Existing Pulsarr service detected, updating...
    echo Stopping service...
    pulsarr-service.exe stop
    call :waitstop
    echo Removing old service registration...
    pulsarr-service.exe uninstall
    call :waitgone
)

echo Installing Pulsarr as a Windows service...
pulsarr-service.exe install
echo Starting Pulsarr service...
pulsarr-service.exe start
echo.
echo Pulsarr is now running as a Windows service.
echo Manage it via services.msc or:
echo   pulsarr-service.exe stop
echo   pulsarr-service.exe start
echo   pulsarr-service.exe restart
pause
exit /b

rem WinSW stop returns before the service reports STOPPED; poll SCM instead of sleeping
:waitstop
for /l %%I in (1,1,30) do (
    sc query pulsarr >nul 2>&1 || exit /b
    sc query pulsarr | find "STOPPED" >nul && exit /b
    timeout /t 1 /nobreak >nul
)
exit /b

rem SCM drops the registration only after all handles close
:waitgone
for /l %%I in (1,1,10) do (
    sc query pulsarr >nul 2>&1 || exit /b
    timeout /t 1 /nobreak >nul
)
exit /b
`

const UNINSTALL_SERVICE_BAT = `@echo off
cd /d "%~dp0"
echo Stopping Pulsarr service...
pulsarr-service.exe stop
call :waitstop
echo Uninstalling Pulsarr service...
pulsarr-service.exe uninstall
if errorlevel 1 (
  echo Failed to uninstall the Pulsarr service.
  pause
  exit /b 1
)
echo.
echo Pulsarr service has been removed.
pause
exit /b

rem WinSW stop returns before the service reports STOPPED; poll SCM instead of sleeping
:waitstop
for /l %%I in (1,1,30) do (
    sc query pulsarr >nul 2>&1 || exit /b
    sc query pulsarr | find "STOPPED" >nul && exit /b
    timeout /t 1 /nobreak >nul
)
exit /b
`

const README_LINUX = `# Pulsarr - Native Install (Linux)

## Quick Start

1. Copy .env.example to .env and edit your settings:
   cp .env.example .env

2. Run Pulsarr:
   ./start.sh

3. Open http://localhost:3003 in your browser.

To stop, press Ctrl+C in the terminal.

## Run as a systemd Service

Create /etc/systemd/system/pulsarr.service:

  [Unit]
  Description=Pulsarr
  After=network.target

  [Service]
  Type=exec
  WorkingDirectory=/opt/pulsarr
  ExecStart=/opt/pulsarr/start.sh
  Restart=on-failure
  RestartSec=10

  [Install]
  WantedBy=multi-user.target

Then enable and start:
  sudo systemctl daemon-reload
  sudo systemctl enable --now pulsarr

Manage with:
  sudo systemctl stop pulsarr
  sudo systemctl restart pulsarr
  sudo journalctl -u pulsarr -f

## Updating

1. Stop Pulsarr (Ctrl+C, or stop the service):
   sudo systemctl stop pulsarr

2. Download the new release zip, then run the updater with its path:
   ./update.sh ~/Downloads/pulsarr-vX.Y.Z-linux-x64.zip
   Pulsarr's program files are replaced; your config and data are left untouched
   wherever .env points them.
   (If you installed with the install script, re-running it updates in place too.)

3. Start Pulsarr:
   ./start.sh
   (or: sudo systemctl start pulsarr)

Migrations run automatically on startup.

## Data & Configuration

- Configuration: .env (copied from .env.example)
- Database and logs: ./data/
`

const README_MACOS = `# Pulsarr - Native Install (macOS)

## Quick Start

1. Run Pulsarr (this creates ~/.config/Pulsarr on first start):
   ./start.sh

   If macOS blocks execution, allow it in System Settings > Privacy & Security,
   or remove the quarantine attribute:
   xattr -r -d com.apple.quarantine .

2. Optional: to configure via .env, copy .env.example to ~/.config/Pulsarr/.env
   and edit it, then restart. Pulsarr reads config from there, not this folder.

3. Open http://localhost:3003 in your browser.

To stop, press Ctrl+C in the terminal.

## Run as a launchd Service

Create ~/Library/LaunchAgents/com.pulsarr.plist:

  <?xml version="1.0" encoding="UTF-8"?>
  <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
    "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
  <plist version="1.0">
  <dict>
    <key>Label</key>
    <string>com.pulsarr</string>
    <key>WorkingDirectory</key>
    <string>/Users/YOU/pulsarr</string>
    <key>ProgramArguments</key>
    <array>
      <string>/Users/YOU/pulsarr/start.sh</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>/Users/YOU/pulsarr/data/logs/pulsarr.log</string>
    <key>StandardErrorPath</key>
    <string>/Users/YOU/pulsarr/data/logs/pulsarr.log</string>
  </dict>
  </plist>

Replace /Users/YOU/pulsarr with your actual install path, then load:
  launchctl load ~/Library/LaunchAgents/com.pulsarr.plist

Manage with:
  launchctl stop com.pulsarr
  launchctl start com.pulsarr
  launchctl unload ~/Library/LaunchAgents/com.pulsarr.plist

## Updating

1. Stop Pulsarr (Ctrl+C, or stop the service):
   launchctl stop com.pulsarr

2. Download the new release zip, then run the updater with its path:
   ./update.sh ~/Downloads/pulsarr-vX.Y.Z-macos-arm64.zip
   Pulsarr's program files are replaced; your config and data are left untouched
   wherever .env points them.
   (If you installed the .app via the DMG, just reinstall the new DMG instead.)

3. Start Pulsarr:
   ./start.sh
   (or: launchctl start com.pulsarr)

Migrations run automatically on startup.

## Data & Configuration

- Configuration and data live in ~/.config/Pulsarr (.env, db, and logs)
`

const README_WINDOWS = `# Pulsarr - Native Install (Windows)

## Quick Start

1. Double-click start.bat or run it from a terminal (this creates
   %PROGRAMDATA%\\Pulsarr on first start):
   start.bat

2. Optional: to configure via .env, copy .env.example to
   %PROGRAMDATA%\\Pulsarr\\.env and edit it, then restart. Pulsarr reads config
   from there, not this folder.

3. Open http://localhost:3003 in your browser.

To stop, press Ctrl+C in the terminal or close the window.

## Run as a Windows Service

Install the service (runs on boot):
  install-service.bat    (run as Administrator)

Manage with:
  pulsarr-service.exe stop
  pulsarr-service.exe start
  pulsarr-service.exe restart

Or use services.msc to manage the "Pulsarr" service.

Remove the service:
  uninstall-service.bat  (run as Administrator)

## Updating

1. Stop Pulsarr (Ctrl+C, close the window, or stop the service):
   pulsarr-service.exe stop

2. Download the new release zip, then run the updater with its path:
   update.bat C:\\Users\\You\\Downloads\\pulsarr-vX.Y.Z-windows-x64.zip
   Pulsarr's program files are replaced; your config and data are left untouched
   wherever .env points them.
   (If you installed with the Windows installer, just run the new installer instead.)

3. Start Pulsarr:
   start.bat
   (or: pulsarr-service.exe start)

Migrations run automatically on startup.

## Data & Configuration

- Configuration and data live in %PROGRAMDATA%\\Pulsarr (.env, db, and logs)
`

const isWindows = process.platform === 'win32'
const binaryName = isWindows ? 'pulsarr.exe' : 'pulsarr'
const zipSuffix = ZIP_SUFFIXES[`${process.platform}-${process.arch}`]
if (!zipSuffix) {
  throw new Error(`Unsupported platform: ${process.platform} ${process.arch}`)
}
const zipName = `pulsarr-v${packageJson.version}-${zipSuffix}`
const outDir = resolve(BUILD_DIR, zipName)
const zipPath = `${outDir}.zip`
const args = new Set(process.argv.slice(2))

function run(cmd: string, cmdArgs: string[], cwd = PROJECT_ROOT) {
  execFileSync(cmd, cmdArgs, { stdio: 'inherit', cwd })
}

function writeScript(name: string, content: string) {
  const path = resolve(outDir, name)
  writeFileSync(path, content)
  chmodSync(path, 0o755)
}

// cmd can miss labels in a batch file with LF line endings
function writeBatch(name: string, content: string) {
  writeFileSync(resolve(outDir, name), content.replaceAll('\n', '\r\n'))
}

function writeEnvExample() {
  const content = readFileSync(resolve(PROJECT_ROOT, '.env.example'), 'utf8')
  const placeholder = /^# tmdbApiKey=$/m
  const tmdbKey = process.env.TMDBAPIKEY
  if (tmdbKey && !placeholder.test(content)) {
    throw new Error('.env.example has no "# tmdbApiKey=" line to fill in')
  }
  writeFileSync(
    resolve(outDir, '.env.example'),
    tmdbKey
      ? content.replace(placeholder, () => `tmdbApiKey=${tmdbKey}`)
      : content,
  )
}

function addServiceWrapper() {
  const wrapper = resolve(outDir, 'pulsarr-service.exe')
  run('curl', ['-fsSL', WINSW_URL, '-o', wrapper])
  const hash = new Bun.CryptoHasher('sha256')
    .update(readFileSync(wrapper))
    .digest('hex')
  if (hash !== WINSW_SHA256) {
    throw new Error(
      `Checksum mismatch for WinSW-x64.exe: expected ${WINSW_SHA256}, got ${hash}`,
    )
  }
  writeFileSync(resolve(outDir, 'pulsarr-service.xml'), WINSW_XML)
}

if (!args.has('--skip-build')) {
  run('bun', ['run', 'build:binary'])
}
const binary = resolve(PROJECT_ROOT, 'dist', binaryName)
if (!existsSync(binary)) {
  throw new Error(`${binary} not found. Run again without --skip-build.`)
}

rmSync(BUILD_DIR, { recursive: true, force: true })
for (const dir of LEGACY_DIRS) {
  mkdirSync(resolve(outDir, dir), { recursive: true })
}
cpSync(binary, resolve(outDir, binaryName))
writeEnvExample()

if (isWindows) {
  writeBatch('start.bat', WINDOWS_START)
  // Installed updaters resume in this file at a fixed byte, so its LF endings and the text above :staged must not change
  writeFileSync(resolve(outDir, 'update.bat'), UPDATE_WINDOWS)
  writeBatch('install-service.bat', INSTALL_SERVICE_BAT)
  writeBatch('uninstall-service.bat', UNINSTALL_SERVICE_BAT)
  addServiceWrapper()
  writeFileSync(resolve(outDir, 'README.txt'), README_WINDOWS)
  // Windows has no zip command, and Git Bash puts a tar that cannot write zips first in PATH
  run(
    resolve(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'),
    ['-a', '-cf', `${zipName}.zip`, zipName],
    BUILD_DIR,
  )
} else {
  writeScript('start.sh', UNIX_START)
  writeScript('update.sh', UPDATE_UNIX)
  writeFileSync(
    resolve(outDir, 'README.txt'),
    process.platform === 'darwin' ? README_MACOS : README_LINUX,
  )
  run('zip', ['-qr', `${zipName}.zip`, zipName], BUILD_DIR)
}

const sizeMb = statSync(zipPath).size / (1024 * 1024)
console.log(`Built ${zipPath} (${sizeMb.toFixed(0)}M)`)

if (args.has('--run')) {
  if (isWindows) {
    execFileSync('cmd', ['/c', 'start.bat'], { stdio: 'inherit', cwd: outDir })
  } else {
    run('./start.sh', [], outDir)
  }
} else {
  rmSync(outDir, { recursive: true })
}
