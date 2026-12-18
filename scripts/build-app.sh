#!/bin/bash
# Сборка TouchBarLayers.app в build/. Только swiftc из Xcode, без зависимостей.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="$ROOT/build/TouchBarLayers.app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS"
cp "$ROOT/app/Info.plist" "$APP/Contents/Info.plist"
swiftc -O -target "$(uname -m)-apple-macos15.0" "$ROOT"/app/Sources/*.swift -o "$APP/Contents/MacOS/TouchBarLayers"
codesign --force --sign - "$APP" >/dev/null
echo "$APP"
