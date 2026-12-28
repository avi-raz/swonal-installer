#!/usr/bin/env bash
# Runs INSIDE the debian container. Extracts Magisk v27.0's tools and patches
# /work/boot.bin, writing /work/magisk_patched.img. Does NOT inject the
# SELinux-weakening / kiosk payload from tonal-freedom's patcher.sh; that is
# swonal-ui's patch-tonal-boot.py job on the host, which keeps SELinux enforcing.
set -euo pipefail

WORK=/work
MAGISK_APK="$WORK/Magisk-v27.0.apk"
MAGISK_URL="https://github.com/topjohnwu/Magisk/releases/download/v27.0/Magisk-v27.0.apk"

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq unzip wget cpio gzip xz-utils ca-certificates >/dev/null

if [ ! -f "$MAGISK_APK" ]; then
  echo "[*] Downloading Magisk v27.0 ..."
  wget -q -O "$MAGISK_APK" "$MAGISK_URL"
fi

PAGESIZE="$(getconf PAGESIZE)"
echo "[*] PAGESIZE=$PAGESIZE (Magisk's magiskboot needs 4096)"
if [ "$PAGESIZE" != "4096" ]; then
  echo "! Container is not using 4 KB pages; magiskboot will segfault. Use a 4 KB-page host." >&2
  exit 3
fi

TMP="$(mktemp -d)"
cd "$TMP"

echo "[*] Extracting Magisk tools ..."
unzip -q -o -j "$MAGISK_APK" "assets/boot_patch.sh"     -d .
unzip -q -o -j "$MAGISK_APK" "assets/util_functions.sh" -d .
unzip -q -o -j "$MAGISK_APK" "assets/stub.apk"          -d .
unzip -q -o -j "$MAGISK_APK" "lib/arm64-v8a/libmagiskboot.so" -d . && mv -f libmagiskboot.so magiskboot
unzip -q -o -j "$MAGISK_APK" "lib/arm64-v8a/libmagiskinit.so" -d . && mv -f libmagiskinit.so magiskinit
unzip -q -o -j "$MAGISK_APK" "lib/arm64-v8a/libmagisk64.so"   -d . && mv -f libmagisk64.so magisk64
unzip -q -o -j "$MAGISK_APK" "lib/armeabi-v7a/libmagisk32.so" -d . && mv -f libmagisk32.so magisk32
cp -f "$MAGISK_APK" magisk.apk
chmod +x boot_patch.sh magiskboot magiskinit magisk64 magisk32

# Magisk's util_functions.sh writes to fd $O33 when sourced by the app; force stdout.
sed -i 's/>&${O33}/>\&1/g' util_functions.sh || true
sed -i 's/>& $O33/>\&1/g'  util_functions.sh || true

# boot_patch.sh calls getprop; provide a stub for Tonal V1 (Android 6, arm64).
cat > getprop <<'EOF'
#!/usr/bin/env bash
case "$1" in
  ro.build.version.sdk) echo 23 ;;
  ro.product.cpu.abi)   echo arm64-v8a ;;
  *) echo "" ;;
esac
EOF
chmod +x getprop
export PATH="$PWD:$PATH"

export KEEPVERITY=true KEEPFORCEENCRYPT=true RECOVERYMODE=false LEGACYSAR=false PATCHVBMETAFLAG=false

cp "$WORK/boot.bin" .
echo "[*] Running Magisk boot_patch.sh ..."
bash boot_patch.sh boot.bin

if [ ! -f new-boot.img ]; then
  echo "! new-boot.img was not produced; Magisk patch failed." >&2
  exit 4
fi
cp -f new-boot.img "$WORK/magisk_patched.img"
echo "[*] Wrote /work/magisk_patched.img"
