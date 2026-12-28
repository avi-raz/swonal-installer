#!/usr/bin/env bash
# Run Magisk v27.0's own boot_patch.sh inside a throwaway Linux container on a
# COPY of boot.bin. No Android phone needed. The Magisk ARM64 binaries run
# natively on Apple Silicon via --platform linux/arm64.
#
# Usage: patch-in-container.sh <work-dir>   (work-dir must contain boot.bin)
# Output: <work-dir>/magisk_patched.img
set -euo pipefail

WORK="${1:?usage: patch-in-container.sh <work-dir containing boot.bin>}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

if [ ! -f "$WORK/boot.bin" ]; then
  echo "! $WORK/boot.bin not found" >&2
  exit 1
fi

echo "[*] Patching in debian:bookworm-slim (linux/arm64), work dir: $WORK"
docker run --rm --platform linux/arm64 \
  -v "$WORK":/work \
  -v "$SCRIPT_DIR":/scripts:ro \
  debian:bookworm-slim \
  bash /scripts/container-magisk.sh

echo "[*] Done: $WORK/magisk_patched.img"
