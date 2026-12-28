# swonal-installer

A local, one-window wizard that walks a Tonal V1 through the whole swonal-ui
journey: **preflight -> back up -> build patched boot -> flash -> install -> verify**.
It runs every command for you, streams the output live, gates the dangerous
steps behind the safe ones, and writes a state file a Claude session can read
when something jams.

> Not affiliated with Tonal Systems, Inc. Rooting and flashing can brick the
> device and the motor applies up to 200 lb of force. Use at your own risk.
> See the swonal-ui runbook and DISCLAIMER before flashing anything.

## Run it

```bash
cd swonal-installer
npm install
npm start
```

Open http://localhost:4777. Run this on the **Mac the Tonal's micro-USB is
plugged into** (so, the MacBook for the real job).

## What each phase does

1. **Preflight** - checks Node, Python, adb, Docker, libusb, mtkclient, the
   swonal-ui checkout and free disk. Non-blocking warnings vs hard blockers.
2. **Back up** - `mtk.py rl` dumps every partition, then verifies `boot.bin` is
   exactly 16 MiB and writes `SHA256SUMS`. Nothing else unlocks until this passes.
3. **Build patched boot** - copies `boot.bin`, Magisk-patches it in a throwaway
   Linux container (no Android phone), then runs swonal-ui's
   `patch-tonal-boot.py` to add key-authed ADB and kiosk unlock while keeping
   SELinux enforcing. Writes `magisk_patched_adb.img`. The Tonal is not touched.
4. **Flash** - writes the patched boot partition. Requires a verified backup and
   typing `FLASH`. The point of no return; restore `boot.bin` the same way if it fails.
5. **Install** - `install-device.sh` over Wi-Fi ADB (kiosk + Termux + daemon).
6. **Verify** - hits `:8765/health` and confirms motor firmware `5.2.18.0`.

## The Claude-readable surface

Everything lands under `~/.swonal-installer/`:

- `STATUS.md` - human + agent summary of every phase, regenerated on each change.
- `state.json` - the full machine state.
- `logs/<phase>.log` - every command's output, timestamped.

If a phase goes **failed** or **blocked**, point a Claude session at
`~/.swonal-installer/STATUS.md`, then the matching log. It never touches the
Tonal or flashes on its own.

## Config (env vars)

- `PORT` (default 4777)
- `SWONAL_UI_DIR` (default `~/Claude/swonal-ui`)
- `SWONAL_MTKCLIENT_DIR` (default `~/mtkclient`)
- `SWONAL_BACKUP_DIR` (default `~/tonal-backup`)
- `SWONAL_TARGET` (ADB target, e.g. `192.168.1.50:5555`)

## Status

Early. Preflight and the container patch pipeline are wired and runnable; the
hardware phases are implemented and gated but have not yet been run end to end
against a real Tonal.
