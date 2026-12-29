#!/bin/bash
# Runs INSIDE the small Linux VM, in a folder holding boot.bin and the Magisk APK's files.
# Runs Magisk v27.0's own boot_patch.sh and writes magisk_patched.img beside it.
# It does NOT weaken SELinux or add ADB: that is swonal-ui's patch-tonal-boot.py, on the Mac.
set -euo pipefail
cd "$(dirname "$0")"

if [ "$(getconf PAGESIZE)" != 4096 ]; then
  echo "! magiskboot needs 4 KB memory pages." >&2
  exit 3
fi

# magiskboot runs here, so it matches the Mac's chip. Everything put in the image is for the Tonal (arm64).
case "$(uname -m)" in
  aarch64) mv lib/arm64-v8a/libmagiskboot.so magiskboot ;;
  x86_64) mv lib/x86_64/libmagiskboot.so magiskboot ;;
  *) echo "! unsupported machine: $(uname -m)" >&2; exit 3 ;;
esac
mv lib/arm64-v8a/libmagiskinit.so magiskinit
mv lib/arm64-v8a/libmagisk64.so magisk64
mv lib/armeabi-v7a/libmagisk32.so magisk32
mv assets/boot_patch.sh assets/util_functions.sh assets/stub.apk .

# boot_patch.sh asks Android for these; answer as a Tonal V1 (Android 6, arm64).
cat > getprop <<'STUB'
#!/bin/bash
case "$1" in
  ro.build.version.sdk) echo 23 ;;
  ro.product.cpu.abi) echo arm64-v8a ;;
esac
STUB
chmod +x getprop boot_patch.sh magiskboot magiskinit magisk64 magisk32
export PATH="$PWD:$PATH"
export OUTFD=1 # where Magisk prints. Do not set BOOTMODE instead: that changes the image.
export KEEPVERITY=true KEEPFORCEENCRYPT=true RECOVERYMODE=false LEGACYSAR=false PATCHVBMETAFLAG=false

bash boot_patch.sh boot.bin
[ -f new-boot.img ] || { echo "! Magisk did not produce an image." >&2; exit 4; }
mv new-boot.img magisk_patched.img
echo "Magisk patch done."
