"""Build a stand-in stock boot image with the Tonal V1 layout (Android header + MediaTek ROOTFS ramdisk).
Used only to exercise the patch pipeline. It contains no Tonal code and would not boot anything."""
import gzip, hashlib, os, random, struct, sys
P = 2048
def pad(b, n): return b + b"\0" * (-len(b) % n)
def entry(i, name, mode, data=b""):
    n = name.encode() + b"\0"
    h = "070701" + "".join("%08x" % v for v in (i, mode, 0, 0, 1, 0, len(data), 0, 0, 0, 0, len(n), 0))
    return pad(pad(h.encode() + n, 4) + data, 4)
cpio = entry(1, "init", 0o100750, b"\x7fELF" + b"stock-init" * 5000) + entry(2, "default.prop", 0o100644, b"ro.secure=1\nro.adb.secure=1\nro.debuggable=0\npersist.sys.usb.config=mtp\n")
cpio += entry(3, "init.rc", 0o100750, b"on init\n") + entry(4, "sbin", 0o040750) + entry(0, "TRAILER!!!", 0)
gz = gzip.compress(pad(cpio, 512), 9, mtime=0)
rd = pad(b"\x88\x16\x88\x58" + struct.pack("<I", len(gz)) + b"ROOTFS", 512).ljust(512, b"\xff") + gz
kz = gzip.compress(random.Random(1).randbytes(5_000_000), 1, mtime=0)
k = pad(b"\x88\x16\x88\x58" + struct.pack("<I", len(kz)) + b"KERNEL", 512).ljust(512, b"\xff") + kz
h = struct.pack("<8sIIIIIIII", b"ANDROID!", len(k), 0x40080000, len(rd), 0x44000000, 0, 0x40F00000, 0x4E000000, P)
h = h.ljust(576, b"\0")
s = hashlib.sha1()
for b in (k, rd, b""): s.update(b); s.update(struct.pack("<I", len(b)))
img = pad(h + s.digest(), P) + pad(k, P) + pad(rd, P)
open(sys.argv[1], "wb").write(img.ljust(16777216, b"\0"))
