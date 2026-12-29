# The real mtkclient read code and scripts/copy-tonal.py against a pretend Tonal's storage.
# fake-copy.py <mtkclient folder> <case>: prints what happened and whether the copy equals the Tonal.
import sys, os, time, struct, random, tempfile, runpy, subprocess
root, case = os.path.abspath(sys.argv[1]), sys.argv[2]
here = os.path.dirname(os.path.abspath(__file__))
os.chdir(root)
MB = 1 << 20
SIZES = [("boot", 16 * MB), ("system", 80 * MB), ("misc", 4096), ("userdata", 300 * MB + 512 * 5)]

def device(changed):
    r = random.Random(7); out = {}
    for name, size in SIZES:
        # userdata: real data first, then empty space, as on a Tonal that is not full
        body = r.randbytes(min(size, 170 * MB)); out[name] = bytearray(body + bytes(size - len(body)))
    if changed == "booted": out["userdata"][1024 + 48] ^= 1      # one byte: the time it was last mounted
    if changed == "small": out["misc"][0] ^= 1
    return out

if len(sys.argv) > 3:  # the copy itself, in its own process because it may end with os._exit
    folder, changed, fault = sys.argv[3:6]
    sys.argv = ["copy-tonal.py", "rl", folder]
    m = runpy.run_path(os.path.join(here, "..", "scripts", "copy-tonal.py"), run_name="test")
    from types import SimpleNamespace as N
    from mtkclient.Library.DA.legacy.dalegacy_lib import DALegacy
    from mtkclient.Library.DA.mtk_da_handler import DaHandler
    dev = device(changed); disk = b"".join(bytes(dev[n]) for n, _ in SIZES)
    parts, at = [], 0
    for n, size in SIZES: parts.append(N(name=n, sector=at // 512, sectors=size // 512)); at += size
    out = bytearray(); cmd = bytearray(); left = {"bytes": -1}
    def usbwrite(d):                              # the reads mtkclient asks for, answered like the Tonal
        cmd.extend(d)
        if cmd[:1] == b"\xd6" and len(cmd) >= 23:
            addr, length, pkt = struct.unpack(">QQI", cmd[3:23]); del cmd[:23]
            out.extend(b"\x5a")
            state["at"], state["end"], state["pkt"] = addr, addr + length, pkt; packet()
        elif cmd[:1] == b"\x5a": del cmd[:1]; packet()
        return True
    state = {"n": 0}
    def packet():
        if state["at"] >= state["end"]: return
        p = disk[state["at"]:min(state["end"], state["at"] + state["pkt"])]; state["at"] += len(p); state["n"] += 1
        out.extend(p + struct.pack(">H", sum(p[:64]) & 0xFFFF))
    def usbread(n, w_max_packet_size=None):
        if state["n"] == 220 and n == MB:
            time.sleep(1)                         # a real Tonal is far slower than the disk
            if fault == "cut": out.clear()        # the cable came out
            if fault == "late": n -= 1000         # some of it arrived too late
        d = bytes(out[:n]); del out[:n]; return d
    da = DALegacy.__new__(DALegacy)
    da.mtk = N(config=N(guiprogress=None)); da.config = N(iot=False, hwcode=0x8163)
    da.daconfig = N(storage=N(flashtype="emmc", flashsize=len(disk)), legacy_storage=N(partitiontype_and_size=lambda parttype, length: (length, 8)))
    from mtkclient.Library.DA.legacy import dalegacy_param as param
    da.Cmd, da.Rsp = param.Cmd, param.Rsp
    da.usbwrite, da.usbread = usbwrite, usbread
    da.check_usb_cmd = lambda: None; da.sdmmc_switch_part = lambda t: None; da.debug = da.info = da.error = lambda *a: None
    flash = N(get_gpt=lambda parttype=None: (b"table", N(partentries=parts)), readflash=da.readflash)
    h = DaHandler.__new__(DaHandler); h.mtk = N(daloader=flash); h.config = N(pagesize=512); h.info = h.error = print
    h.da_rl(folder, "user", [], display=False)
    sys.exit(0)

def go(folder, changed="no", fault="no", again=False):
    env = {**os.environ, **({"SWONAL_CONTINUE": "1"} if again else {})}
    r = subprocess.run([sys.executable, "-B", __file__ if os.path.isabs(__file__) else os.path.join(here, "fake-copy.py"), root, case, folder, changed, fault], capture_output=True, text=True, env=env)
    said = [l for l in r.stdout.splitlines() if l.startswith(("Copy stopped", "Cannot", "Earlier"))]
    return f"exit {r.returncode} {' '.join(said)}"

with tempfile.TemporaryDirectory() as d:
    same = lambda dev: all(open(f"{d}/{n}.bin", "rb").read() == bytes(dev[n]) for n, _ in SIZES)
    have = lambda: os.path.getsize(d + "/userdata.bin")
    if case == "fresh": print(go(d), "| identical:", same(device("no")))
    elif case == "shifted":                       # an older app version kept going after a gap
        print(go(d)); f = f"{d}/userdata.bin"; b = open(f, "rb").read(); open(f, "wb").write((b[:90 * MB] + b[90 * MB + 1000:])[:250 * MB])
        print(go(d, again=True))
    elif case in ("cut", "late"):
        print(go(d, fault=case)); n = have(); print("prefix good:", open(d + "/userdata.bin", "rb").read() == bytes(device("no")["userdata"][:n]), "MB kept:", n // MB)
        print(go(d, again=True), "| identical:", same(device("no")))
    else:                                         # cut, then changed
        print(go(d, fault="cut")); n = have()
        print(go(d, case, again=True), "| untouched:", have() == n, "| identical:", have() > n and same(device(case)))
