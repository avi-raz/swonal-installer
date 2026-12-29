import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const BOOT_SIZE = 16777216; // the boot partition is exactly 16 MiB on a Tonal V1

/** Hash as a stream: userdata.bin is ~25 GB and fs.readFileSync refuses anything over 2 GiB. */
export function sha256File(file: string, onBytes: (n: number) => void = () => {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file, { highWaterMark: 4 << 20 })
      .on('error', reject)
      .on('data', (d) => {
        h.update(d);
        onBytes(d.length);
      })
      .on('end', () => resolve(h.digest('hex')));
  });
}

/** Partition name -> size in bytes, read from the gpt.bin that `mtk.py rl` writes. Null if unreadable. */
export function parseGpt(gpt: Buffer): Map<string, number> | null {
  const at = gpt.indexOf('EFI PART', 0, 'latin1');
  if (at < 512 || at + 92 > gpt.length) return null;
  const sector = 512; // eMMC
  const disk = at - sector; // the header lives in LBA 1
  const table = disk + Number(gpt.readBigUInt64LE(at + 72)) * sector;
  const count = gpt.readUInt32LE(at + 80);
  const size = gpt.readUInt32LE(at + 84);
  if (size < 128 || count > 1024) return null;
  const out = new Map<string, number>();
  for (let i = 0; i < count; i++) {
    const e = table + i * size;
    if (e + 128 > gpt.length) break;
    if (gpt.subarray(e, e + 16).every((b) => b === 0)) continue;
    const first = gpt.readBigUInt64LE(e + 32);
    const last = gpt.readBigUInt64LE(e + 40);
    const name = gpt.toString('utf16le', e + 56, e + 128).split('\0')[0];
    if (name) out.set(name, Number(last - first + 1n) * sector);
  }
  return out.size ? out : null;
}

/** Problems with a dump folder; an empty list means every partition is there at its full size. */
export function dumpProblems(dir: string): string[] {
  const boot = path.join(dir, 'boot.bin');
  if (!fs.existsSync(boot)) return ['boot.bin is missing'];
  const problems: string[] = [];
  const bytes = fs.statSync(boot).size;
  if (bytes !== BOOT_SIZE) problems.push(`boot.bin is ${bytes} bytes, expected ${BOOT_SIZE}`);
  const gptFile = path.join(dir, 'gpt.bin');
  const parts = fs.existsSync(gptFile) ? parseGpt(fs.readFileSync(gptFile)) : null;
  if (!parts) return [...problems, 'the partition table (gpt.bin) is missing or unreadable, so the copy cannot be checked for completeness'];
  for (const [name, want] of parts) {
    const f = path.join(dir, `${name}.bin`);
    if (!fs.existsSync(f)) problems.push(`${name}.bin is missing`);
    else if (name !== 'boot' && fs.statSync(f).size !== want) problems.push(`${name}.bin is ${fs.statSync(f).size} bytes, expected ${want}`);
  }
  return problems;
}

/** Left in a folder whose first part no longer matches the Tonal, so it is never offered again. */
export const STALE = 'cannot-be-continued.txt';

/** An interrupted copy that is worth finishing: how much is there, or null. */
export function partialCopy(dir: string | null): { done: number; total: number } | null {
  if (!dir || !fs.existsSync(path.join(dir, 'gpt.bin')) || fs.existsSync(path.join(dir, STALE))) return null;
  const parts = parseGpt(fs.readFileSync(path.join(dir, 'gpt.bin')));
  if (!parts || !dumpProblems(dir).length) return null;
  let done = 0;
  let total = 0;
  let worth = false;
  for (const [name, want] of parts) {
    const f = path.join(dir, `${name}.bin`);
    const have = fs.existsSync(f) ? fs.statSync(f).size : 0;
    total += want;
    done += Math.min(have, want);
    // scripts/copy-tonal.py reads anything up to 64 MiB again, and the last 32 MiB of a cut-off file.
    if (want > 64 << 20 && have <= want && have > 96 << 20) worth = true;
  }
  return worth ? { done, total } : null;
}

/** Is this boot image stock, or already Magisk-patched? Same layout patch-tonal-boot.py reads. */
export function bootKind(img: Buffer): 'stock' | 'patched' | 'invalid' | 'unknown' {
  if (img.length < 4096 || img.toString('latin1', 0, 8) !== 'ANDROID!') return 'invalid';
  const kernel = img.readUInt32LE(8);
  const ramdisk = img.readUInt32LE(16);
  const page = img.readUInt32LE(36);
  if (!page) return 'invalid';
  const off = page + Math.ceil(kernel / page) * page;
  try {
    const cpio = zlib.gunzipSync(img.subarray(off + 512, off + ramdisk)); // 512-byte MediaTek ROOTFS header
    return cpio.includes('overlay.d') || cpio.includes('.backup/.magisk') || cpio.includes('.backup/init') ? 'patched' : 'stock';
  } catch {
    return 'unknown'; // not the expected ramdisk; the caller logs it and the injector will refuse it later
  }
}
