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

# An old-style zip without its dist folder has to be refused before anything is replaced
mkdir -p "$WORK"/pulsarr-broken/{node_modules,migrations,packages}
touch "$WORK"/pulsarr-broken/{bun,bun.exe,start.sh,start.bat}
case "$OS" in
  MINGW* | MSYS*) (cd "$WORK" && /c/Windows/System32/tar.exe -a -cf broken.zip pulsarr-broken) ;;
  *) (cd "$WORK" && zip -qr broken.zip pulsarr-broken) ;;
esac
if refusal="$(update "$WORK/broken.zip")"; then
  echo "The updater accepted an incomplete zip" >&2
  exit 1
fi
grep "zip is incomplete" <<< "$refusal"

start
login
stop

update "$PREVIOUS"
if [ ! -e bun ] && [ ! -e bun.exe ] && [ ! -e pulsarr ] && [ ! -e pulsarr.exe ]; then
  echo "Going back to the previous release left no program behind" >&2
  exit 1
fi
grep -q listenPort=3910 "$config/.env"
