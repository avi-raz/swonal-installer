"""Runs mtkclient's `rl` (copy every partition) with two changes:

    cd <mtkclient folder> && python3 copy-tonal.py rl <folder> --serialport DETECT

1. mtkclient ignores data that arrives late, then keeps copying with everything after it shifted. Here
   the copy stops instead, so whatever is on disk is good up to where it stopped.
2. With SWONAL_CONTINUE=1 it finishes the copy already in <folder>. It first reads samples of that copy
   from the Tonal again, and writes nothing unless they all match.

Exit codes: 3 = the connection or the disk failed, 4 = the Tonal has changed since the first part was copied.
"""
import os
import sys

sys.path.insert(0, os.getcwd())
import mtk  # noqa: E402
from mtkclient.Library.DA import mtk_da_handler  # noqa: E402
from mtkclient.Library.DA.legacy import dalegacy_lib  # noqa: E402

MB = 1 << 20
SMALL = 64 * MB  # up to this size a partition is simply read again (same number in src/image.ts)
REDO = 32 * MB   # the end of an interrupted file is read again, in case the Mac lost power while writing it
append = set()


def stop(message, code=3):
    print("\n" + message, flush=True)
    os._exit(code)  # also ends the other thread


def writedata(filename, rq):
    try:
        with open(filename, "ab" if filename in append else "wb", buffering=8 * MB) as wf:
            full = 0
            short = None
            while True:
                block = rq.get(timeout=300)
                if short is not None and block is not None:
                    wf.flush()
                    stop("Copy stopped: some data from the Tonal went missing. What is on disk is good up to here.")
                if block is None:
                    if short is not None:
                        wf.write(short)
                    break
                full = max(full, len(block))
                if len(block) < full:
                    short = block  # fine as the very last block, a gap anywhere else
                else:
                    wf.write(block)
    except Exception as e:
        stop(f"Copy stopped: could not write {filename}: {e!r}")
    finally:
        rq.task_done()


def samples(path, keep):
    """Offsets to compare: the start, a spread, and the last block that has something in it."""
    last = (keep - 1) // MB * MB
    with open(path, "rb") as f:
        def block(at):
            f.seek(at)
            return f.read(min(MB, keep - at))

        def before(at, floor):  # empty space matches anything, so step back to real data
            while at > floor:
                b = block(at)
                if b.count(b[0]) != len(b):
                    return at
                at -= MB
            return floor
        marks = [last * i // 8 // MB * MB for i in range(9)]
        # The last one looks all the way back: if any data had gone missing, it would be out of place here.
        at = {0, before(last, 0)} | {before(b, a) for a, b in zip(marks, marks[1:])}
        return [(a, block(a)) for a in sorted(at)]


def finish(self, directory, parttype, skip, display=True):
    flash = self.mtk.daloader
    data, table = flash.get_gpt(parttype=parttype)
    if not table:
        stop("Copy stopped: the Tonal's partition table could not be read.")
    changed = "Cannot continue: the Tonal has changed since the first part was copied"
    with open(os.path.join(directory, "gpt.bin"), "rb") as f:
        if f.read() != data:
            stop(f"{changed} (partition table).", 4)

    todo = []
    checked = 0
    for p in table.partentries:
        path = os.path.join(directory, p.name + ".bin")
        start = p.sector * self.config.pagesize
        size = p.sectors * self.config.pagesize
        have = os.path.getsize(path) if os.path.exists(path) else 0
        keep = 0 if size <= SMALL or have > size else size if have == size else max(0, (have - REDO) // MB * MB)
        if keep:
            for at, mine in samples(path, keep):
                now = flash.readflash(addr=start + at, length=len(mine), filename="", parttype=parttype, display=False)
                if not now or len(now) != len(mine):
                    stop("Copy stopped: the connection broke while checking the earlier copy.")
                if now != mine:
                    stop(f"{changed} ({p.name} at {at}).", 4)
                checked += 1
        if keep < size:
            todo.append((p, path, start, size, keep))
    print(f"Earlier copy matches the Tonal ({checked} samples). Continuing.", flush=True)

    for p, path, start, size, keep in todo:
        self.info(f"Dumping partition {p.name} from byte {keep} of {size} as {path}.")
        if keep:
            os.truncate(path, keep)
            append.add(path)
        ok = flash.readflash(addr=start + keep, length=size - keep, filename=path, parttype=parttype, display=display)
        if not ok or os.path.getsize(path) != size:
            stop(f"Copy stopped: {p.name} did not arrive completely.")
    self.info("All Dumped partitions success.")


dalegacy_lib.writedata = writedata  # the Tonal's chip (MT8163) uses mtkclient's "legacy" mode
if os.environ.get("SWONAL_CONTINUE"):
    mtk_da_handler.DaHandler.da_rl = finish

if __name__ == "__main__":
    sys.exit(mtk.main() or 0)
