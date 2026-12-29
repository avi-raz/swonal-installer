#!/bin/bash
# Builds, signs and notarizes "Swonal Installer.app" and puts it in a disk image under build/.
#   npm run app                      signed, not notarized (opens on this Mac only)
#   NOTARY_KEY=<p8> NOTARY_KEY_ID=<id> NOTARY_ISSUER=<id> npm run app     for other Macs
# SIGN_ID overrides which certificate to use. Needs Xcode and an Apple Silicon Mac.
set -euo pipefail
cd "$(dirname "$0")/.."
VERSION="$(node -p 'require("./package.json").version')"
SIGN_ID="${SIGN_ID:-Developer ID Application}"
APP="build/Swonal Installer.app"
RES="$APP/Contents/Resources"
DMG="build/Swonal-Installer-$VERSION.dmg"

npm run -s typecheck
npm run -s parts
rm -rf "$APP" "$DMG"
mkdir -p "$APP/Contents/MacOS" "$RES/app/dist" build/icon.iconset

npx esbuild src/server.ts --bundle --platform=node --target=node26 --format=cjs --log-level=warning \
  --define:import.meta.url=__here --banner:js='const __here = require("url").pathToFileURL(__filename).href;' --outfile="$RES/app/dist/server.cjs"
cp -R public scripts requirements-mac.txt "$RES/app/"
rm "$RES/app/scripts/build-app.sh" "$RES/app/scripts/fetch-parts.ts" "$RES/app/scripts/fix-mtkclient.py"
ditto build/parts "$RES/parts"

swiftc -O -swift-version 5 -target arm64-apple-macos13.5 mac/main.swift -o "$APP/Contents/MacOS/Swonal Installer"
swift mac/icon.swift build/icon.png
for s in 16 32 128 256 512; do
  sips -z $s $s build/icon.png --out build/icon.iconset/icon_${s}x$s.png >/dev/null
  sips -z $((s * 2)) $((s * 2)) build/icon.png --out "build/icon.iconset/icon_${s}x$s@2x.png" >/dev/null
done
iconutil -c icns build/icon.iconset -o "$RES/AppIcon.icns"
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.aviraz.swonal-installer</string>
<key>CFBundleName</key><string>Swonal Installer</string>
<key>CFBundleExecutable</key><string>Swonal Installer</string>
<key>CFBundleIconFile</key><string>AppIcon</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>$VERSION</string>
<key>CFBundleVersion</key><string>$VERSION</string>
<key>LSMinimumSystemVersion</key><string>13.5</string>
<key>NSHighResolutionCapable</key><true/>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
<key>NSLocalNetworkUsageDescription</key><string>The installer talks to your Tonal over Wi-Fi.</string>
</dict></plist>
PLIST

# --- signing: every program inside, innermost first, each with only what it needs ---
ent() { # ent <file> <entitlement>...
  local f="$1"; shift
  { echo '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>'; for k in "$@"; do echo "<key>com.apple.security.$k</key><true/>"; done; echo '</dict></plist>'; } > "$f"
}
ent build/node.ent cs.allow-jit cs.allow-unsigned-executable-memory
ent build/python.ent cs.allow-dyld-environment-variables cs.allow-jit cs.allow-unsigned-executable-memory
ent build/lima.ent virtualization network.client network.server
sign() { codesign --force --timestamp --options runtime --sign "$SIGN_ID" "$@" 2>&1 | { grep -v 'replacing existing signature' || true; }; }

n=0
while IFS= read -r -d '' f; do
  file -b "$f" | grep -q '^Mach-O' || continue
  case "$f" in
    */parts/node/bin/node) sign --entitlements build/node.ent "$f" ;;
    */parts/python/bin/*) sign --entitlements build/python.ent "$f" ;;
    */parts/lima/bin/limactl) sign --entitlements build/lima.ent "$f" ;;
    *) sign "$f" ;;
  esac
  n=$((n + 1))
done < <(find "$RES/parts" -type f -print0)
sign "$APP"
codesign --verify --deep --strict "$APP"
echo "signed $n programs and the app"

if [ -n "${NOTARY_KEY:-}" ]; then
  notarize() { # a rejected submission must stop the build
    xcrun notarytool submit "$1" --key "$NOTARY_KEY" --key-id "$NOTARY_KEY_ID" --issuer "$NOTARY_ISSUER" --wait --timeout 45m --output-format json > build/notary.json || { cat build/notary.json; return 1; }
    grep -q '"status" *: *"Accepted"' build/notary.json || { cat build/notary.json; return 1; }
  }
  ditto -c -k --keepParent "$APP" build/notarize.zip
  notarize build/notarize.zip
  xcrun stapler staple -q "$APP"
fi

rm -rf build/dmg && mkdir build/dmg
ditto "$APP" "build/dmg/Swonal Installer.app"
ln -s /Applications build/dmg/Applications
hdiutil create -quiet -volname "Swonal Installer" -srcfolder build/dmg -ov -format UDZO "$DMG"
codesign --force --timestamp --sign "$SIGN_ID" "$DMG"
if [ -n "${NOTARY_KEY:-}" ]; then notarize "$DMG"; xcrun stapler staple -q "$DMG"; fi
rm -rf build/dmg build/notarize.zip
echo "$DMG  $(du -h "$DMG" | cut -f1)  sha256 $(shasum -a 256 "$DMG" | cut -d' ' -f1)"
