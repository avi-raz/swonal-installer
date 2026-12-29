# A pretend Tonal on a pseudo-terminal: fake-tonal.py <mtkclient folder> <case>
import sys, os, pty, threading, time, tty, logging
sys.path.insert(0, sys.argv[1]); case = sys.argv[2]
import serial
from mtkclient.Library.Port import Port
from mtkclient.Library.Connection.seriallib import SerialClass
m, s = pty.openpty(); tty.setraw(m); tty.setraw(s)
def tonal():
    done = case == "already"; tail = b""
    while True:
        try: b = os.read(m, 1)
        except OSError: return
        if done:
            if case == "slow": time.sleep(0.1)     # answers after 100 ms
            os.write(m, b); continue
        os.write(m, bytes([~b[0] & 0xFF])); tail = (tail + b)[-4:]
        if tail == b"\xa0\x0a\x50\x05":
            done = True
            if case == "stale": os.write(m, b"READY")  # leftover bytes
threading.Thread(target=tonal, daemon=True).start()
c = SerialClass(logging.INFO, {}, -1); c.device = serial.Serial(os.ttyname(s), timeout=1); c.connected = True
p = Port.__new__(Port); p.cdc = c; p.info = p.debug = lambda *a: None
p.usbwrite, p.usbread = c.usbwrite, c.usbread
if case == "lost":
    c.device.close(); r = []
    t = threading.Thread(target=lambda: r.append(p.run_serial_handshake()), daemon=True); t.start(); t.join(3)
    print("returns so it can reconnect" if r == [False] else "STUCK FOREVER"); (sys.stdout.flush(), os._exit(0))
r = []
t = threading.Thread(target=lambda: r.append((p.run_serial_handshake(), p.echo(b"\xfd"))), daemon=True); t.start(); t.join(5)
print("handshake %s, first command %s" % (r[0][0], "ok" if r[0][1] else "SYNC ERROR") if r else "STUCK FOREVER"); (sys.stdout.flush(), os._exit(0))
