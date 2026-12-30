#!/bin/bash
# Updates a previous release zip to a new one, twice, and checks that it starts with its settings and data.
# Usage: check-native.sh <previous-zip> <new-zip>
set -euo pipefail

PREVIOUS="$(realpath "$1")"
NEW="$(realpath "$2")"
CHECK_STARTUP="$(cd "$(dirname "$0")" && pwd)/check-startup.sh"
WORK="$(mktemp -d)"
APP="$WORK/app"
LOG="$WORK/pulsarr.log"
URL="http://127.0.0.1:3910"
OS="$(uname -s)"
pid=""

stop() {
  case "$OS" in
    MINGW* | MSYS*)
      taskkill //F //IM pulsarr.exe //IM bun.exe > /dev/null 2>&1 || true
      ;;
    *) [ -z "$pid" ] || kill "$pid" 2> /dev/null || true ;;
  esac
  [ -z "$pid" ] || wait "$pid" || true
  pid=""
}

finish() {
  code=$?
  stop
  [ "$code" = 0 ] || cat "$LOG" || true
  rm -rf "$WORK" || true
}
trap finish EXIT

start() {
  case "$OS" in
    MINGW* | MSYS*) PULSARR_SERVICE=1 cmd //c start.bat >> "$LOG" 2>&1 & ;;
    *) ./start.sh >> "$LOG" 2>&1 & ;;
  esac
  pid=$!
  sh "$CHECK_STARTUP" "$URL"
}

update() {
  case "$OS" in
    MINGW* | MSYS*) cmd //c update.bat "$(cygpath -w "$1")" ;;
    *) ./update.sh "$1" ;;
  esac
}

program_files() {
  ls pulsarr pulsarr.exe bun bun.exe package.json dist/server.js 2> /dev/null || true
}

create_admin() {
  curl -fsS --json '{"email":"ci@example.com","username":"ci-user","password":"ci-password"}' "$URL/v1/users/create-admin"
}

login() {
  curl -fsS --json '{"login":"ci-user","password":"ci-password"}' "$URL/v1/users/login"
}

case "$OS" in
  # Git Bash has no unzip, and tar.exe fails on a non-ASCII file name in the v1.2.0 zip
  MINGW* | MSYS*)
    ZIP="$(cygpath -w "$PREVIOUS")" DEST="$(cygpath -w "$WORK")" powershell -NoProfile -Command \
      '$ErrorActionPreference = "Stop"; Expand-Archive -LiteralPath $env:ZIP -DestinationPath $env:DEST -Force'
    ;;
  *) unzip -q "$PREVIOUS" -d "$WORK" ;;
esac
mv "$WORK"/pulsarr-*/ "$APP"
cd "$APP"
previous_files="$(program_files)"

# Linux keeps settings and data beside the program, so the update has to leave them alone
if [ "$OS" = Linux ]; then
  config="$APP"
else
  config="$WORK/data"
  mkdir "$config"
  export dataDir="$config"
fi
echo "listenPort=3910" > "$config/.env"

# v1.2.0 cannot start on macOS 26 and older, where migration 101 fails
if [ "$OS" != Darwin ]; then
  start
  create_admin
  stop
fi

update "$NEW"
start
for leftover in bun bun.exe bun.lock package.json dist node_modules migrations packages; do
  if [ -e "$leftover" ]; then
    echo "$leftover is still there after the update" >&2
    exit 1
  fi
done
if [ "$OS" = Darwin ]; then create_admin; else login; fi
stop

# The first update ran the previous updater, this one runs the new one
update "$NEW"

# An old-style zip with something missing has to be refused before anything is replaced
for missing in dist package.json; do
  broken="pulsarr-without-$missing"
  mkdir -p "$WORK/$broken"/{dist,node_modules,migrations,packages}
  touch "$WORK/$broken"/{bun,bun.exe,package.json,start.sh,start.bat}
  rm -r "${WORK:?}/$broken/$missing"
  case "$OS" in
    MINGW* | MSYS*) (cd "$WORK" && /c/Windows/System32/tar.exe -a -cf "$broken.zip" "$broken") ;;
    *) (cd "$WORK" && zip -qr "$broken.zip" "$broken") ;;
  esac
  if refusal="$(update "$WORK/$broken.zip")"; then
    echo "The updater accepted a zip without $missing" >&2
    exit 1
  fi
  grep "zip is incomplete" <<< "$refusal"
done

start
login
stop

update "$PREVIOUS"
if [ "$(program_files)" != "$previous_files" ]; then
  echo "Going back to the previous release left these program files:" >&2
  program_files >&2
  exit 1
fi
grep -q listenPort=3910 "$config/.env"
