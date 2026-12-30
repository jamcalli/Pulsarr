#!/bin/bash
### Description: Pulsarr macOS .app bundle builder
### Creates a macOS application bundle from the native build
###
### Usage:
###   ./build-app.sh <version> <arch>
###   ./build-app.sh v0.10.0 arm64
###
### Requires: Running from the extracted native build directory

set -euo pipefail

VERSION="${1:?Usage: build-app.sh <version> <arch>}"
ARCH="${2:?Usage: build-app.sh <version> <arch>}"

VERSION_NUM="${VERSION#v}"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
APP="Pulsarr.app"

echo "Building ${APP} version ${VERSION} for ${ARCH}..."

rm -rf "$APP"

mkdir -p "$APP/Contents/MacOS"
mkdir -p "$APP/Contents/Resources"

# LaunchAgents run Contents/MacOS/pulsarr, so the wrapper keeps that name
cp pulsarr "$APP/Contents/MacOS/pulsarr-server"
chmod +x "$APP/Contents/MacOS/pulsarr-server"

cp .env.example "$APP/Contents/Resources/"
cp "${SCRIPT_DIR}/pulsarr.icns" "$APP/Contents/Resources/"

cat > "$APP/Contents/MacOS/pulsarr" << 'WRAPPER_EOF'
#!/bin/bash
set -euo pipefail

export dataDir="$HOME/.config/Pulsarr"

mkdir -p "$dataDir/db" "$dataDir/logs"

if [[ ! -f "$dataDir/.env" ]]; then
    cp "$(dirname "$0")/../Resources/.env.example" "$dataDir/.env"
    echo "Created $dataDir/.env - please configure before first run"
fi

# The full path lets "pkill -f Pulsarr.app" find the process
cd "$(dirname "$0")"
exec "$PWD/pulsarr-server" "$@"
WRAPPER_EOF
chmod +x "$APP/Contents/MacOS/pulsarr"

cat > "$APP/Contents/Info.plist" << PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleName</key>
    <string>Pulsarr</string>
    <key>CFBundleDisplayName</key>
    <string>Pulsarr</string>
    <key>CFBundleExecutable</key>
    <string>pulsarr</string>
    <key>CFBundleIdentifier</key>
    <string>com.pulsarr.app</string>
    <key>CFBundleVersion</key>
    <string>${VERSION_NUM}</string>
    <key>CFBundleShortVersionString</key>
    <string>${VERSION_NUM}</string>
    <key>CFBundleIconFile</key>
    <string>pulsarr</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>LSMinimumSystemVersion</key>
    <string>13.0</string>
    <key>NSHighResolutionCapable</key>
    <true/>
    <key>LSUIElement</key>
    <true/>
</dict>
</plist>
PLIST_EOF

OUTPUT_NAME="pulsarr-${VERSION}-macos-${ARCH}.dmg"

if command -v create-dmg &> /dev/null; then
    create-dmg \
        --volname "Pulsarr" \
        --window-pos 200 120 \
        --window-size 600 400 \
        --icon-size 100 \
        --icon "Pulsarr.app" 150 185 \
        --app-drop-link 450 185 \
        --hide-extension "Pulsarr.app" \
        "$OUTPUT_NAME" \
        "$APP"
else
    echo "create-dmg not found, using hdiutil fallback..."

    DMG_TEMP="dmg_temp"
    mkdir -p "$DMG_TEMP"
    cp -r "$APP" "$DMG_TEMP/"
    ln -s /Applications "$DMG_TEMP/Applications"

    hdiutil create -volname "Pulsarr" -srcfolder "$DMG_TEMP" -ov -format UDZO "$OUTPUT_NAME"
    rm -rf "$DMG_TEMP"
fi

rm -rf "$APP"

echo "Created ${OUTPUT_NAME}"
