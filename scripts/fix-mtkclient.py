"""Fixes mtkclient's serial connection on a Mac (swonal-ui runbook, phase 1, step 6).

    python3 fix-mtkclient.py [mtkclient folder]      default: the copy Swonal Installer unpacked
Safe to run twice. Changes two files in that folder and nothing else.
"""
import os
import sys

root = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser("~/.swonal-installer/tools/mtkclient")
lib = os.path.join(root, "mtkclient", "Library")

EDITS = [
    # The Tonal's answers were given only 20 ms to arrive.
    ("Connection/seriallib.py",
     """        if timeout == 0 and maxtimeout != 0:
            timeout = maxtimeout / 1000  # Some code calls this with ms delays, some with seconds.
""",
     """        if timeout == 0:
            timeout = (maxtimeout / 1000) if maxtimeout != 0 else 0.5
"""),
    # Clear leftover bytes, accept a Tonal that already shook hands, and reconnect if it went away.
    ("Port.py",
     """        i = 0
        startcmd = b"\\xa0\\x0a\\x50\\x05"  # 5F F5 AF FA
        length = len(startcmd)
        try:
            while i < length:
                if ep_out(int.to_bytes(startcmd[i], 1, 'little')):
                    v = ep_in(1, timeout=20)  # Do not wait 1 sec, bootloader is only active for 0.3 sec.
                    if len(v) == 1 and v[0] == ~(startcmd[i]) & 0xFF:
                        i += 1
                    else:
                        i = 0
            self.info("Device detected :)")
""",
     """        i = 0
        echoes = 0
        startcmd = b"\\xa0\\x0a\\x50\\x05"  # 5F F5 AF FA
        length = len(startcmd)
        try:
            while i < length:
                if ep_out(int.to_bytes(startcmd[i], 1, 'little')):
                    v = ep_in(1, timeout=20)  # Do not wait 1 sec, bootloader is only active for 0.3 sec.
                    if len(v) == 1 and v[0] == ~(startcmd[i]) & 0xFF:
                        i += 1
                        echoes = 0
                    else:
                        echoes = echoes + 1 if i == 0 and v == b"\\xa0" else 0
                        i = 0
                        if echoes == 2:
                            self.info("Already handshaken.")
                            break
                else:
                    self.info("Connection lost, waiting for the device again.")
                    self.cdc.close()
                    return False
            time.sleep(0.02)
            if self.cdc.device.in_waiting:
                self.cdc.device.read(self.cdc.device.in_waiting)
            self.info("Device detected :)")
"""),
]

plan = []
for name, old, new in EDITS:
    path = os.path.join(lib, name)
    with open(path, encoding="utf-8") as f:
        text = f.read()
    if new in text:
        continue
    if text.count(old) != 1:
        sys.exit(f"{name} is not the version this fix is for. Nothing was changed.")
    plan.append((path, text.replace(old, new)))
for path, text in plan:
    with open(path + ".tmp", "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(path + ".tmp", path)
print("Fix applied." if plan else "Already fixed.", "Go back to Swonal Installer and start the backup again.")
