#!/usr/bin/env bash
# Signs the Debug build for this Mac and opens it. Needs DEVELOPMENT_TEAM, and Xcode signed in to it: the first run
# registers this Mac and makes the development profiles, which Finder and the keychain ask for.
set -euo pipefail
DIR=$(cd "$(dirname "$0")/.." && pwd)
: "${DEVELOPMENT_TEAM:?Set DEVELOPMENT_TEAM to the id of your team}"
cd "$DIR"
xcodebuild -project HushOSMac.xcodeproj -scheme HushOS -configuration Debug -destination 'platform=macOS,arch=arm64' \
    -derivedDataPath DerivedData -skipPackagePluginValidation -quiet \
    -allowProvisioningUpdates -allowProvisioningDeviceRegistration DEVELOPMENT_TEAM="$DEVELOPMENT_TEAM" build
APP=$DIR/DerivedData/Build/Products/Debug/HushOS.app
# The copy that runs from here, and no other HushOS.
pkill -f "$APP/Contents/MacOS/HushOS" || true
while pgrep -f "$APP/Contents/MacOS/HushOS" > /dev/null; do sleep 0.3; done
open "$APP"
