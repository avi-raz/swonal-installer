# Swonal Installer

**This is an unofficial Mac installer for [swonal-ui](https://github.com/brombomb/swonal-ui) by brombomb and its contributors.** The kiosk,
the motor daemon, the boot patcher and the runbook this app follows are theirs. If it helps you, star and thank the original project.
They have not checked this app, so report problems with the installer here, not there.

A Mac app that walks a Tonal V1 through the whole swonal-ui journey, one step at a time:
**set up, back up, build the boot image, flash, first boot, install, verify.**

> Not affiliated with Tonal Systems, Inc. Rooting and flashing can brick the device, and the motor
> applies up to 200 lb of force. Use at your own risk. Read the swonal-ui runbook and DISCLAIMER first.

## Get it

Download the `.dmg` from the [latest release](https://github.com/avi-raz/swonal-installer/releases/latest),
open it, and drag **Swonal Installer** to Applications.

You need:

- a Mac with Apple Silicon (M1 or later) and macOS 13.5 or later
- 40 GB free, and power for the whole backup
- a USB **data** cable to the Tonal's micro-USB port
- an internet connection

Nothing else. No Homebrew, Xcode, Docker or Terminal: Python, mtkclient, Magisk, swonal-ui and a small
Linux helper are inside the app. The one exception is Google's Android tools (17 MB), which Google does
not let others pass on, so Set up downloads them from Google.

## The steps

Each step shows what is happening, how far along it is and what to do next. The backup shows the time left. The technical log is
there if you want it, closed until you open it.

1. **Set up** copies the tools into the app's own folder and tests that each one runs.
2. **Back up** reads every partition over USB (about 30 GB, 2.5 to 3 hours) and checks each file against
   the Tonal's own partition table. Every new backup gets its own folder, so a finished one is never overwritten.
   If it is interrupted, **Continue backup** picks up where it stopped. Keep the Tonal switched off until then:
   if it starts up normally, its data changes and the backup has to start over. The app checks for that.
3. **Build boot image** patches a copy of your boot partition on the Mac. The Tonal is not touched.
4. **Flash** writes that image. It needs a verified backup and the typed word `FLASH`. It only counts as
   done when the tool confirms the write.
5. **First boot** finishes Magisk, turns off Tonal updates and switches on Wi-Fi access.
6. **Install** puts the kiosk, Termux and the motor daemon on the Tonal over Wi-Fi.
7. **Verify** checks the daemon, motor firmware `5.2.18.0`, and that everything starts after a restart.

## Status

The app, setup, boot image pipeline and safety checks are tested, using a stand-in boot image. Back up has connected to and copied
from a real Tonal. Continuing an interrupted backup is tested against a stand-in only. **Flash and the steps after it have not yet been run on one.**

## When something fails

Everything is under `~/.swonal-installer/`: `STATUS.md` (summary), `state.json`, and `logs/<step>.log`.
Backups are in `~/tonal-backup/`. Quit the app before deleting the first folder; never delete the second.

## Planned

Letting a helper elsewhere [watch progress, with your consent](docs/plan-watch-only-sharing.md). Nothing is sent anywhere today.

## Build it

Needs Xcode, Node 24 or later and an Apple Silicon Mac.

```bash
git clone https://github.com/avi-raz/swonal-installer.git
cd swonal-installer
npm install
npm test
npm run app
```

`scripts/build-app.sh` explains signing and notarizing. For development, `npm run parts` once, then `npm start`
and open http://localhost:4777.

## What is inside

Each part is pinned by checksum in `src/parts.ts`, with the address of its source or release:
mtkclient and Magisk (GPL-3.0), swonal-ui, Lima and Alpine Linux, Python, Node.js, and the Python packages
in `requirements-mac.txt`. Each keeps its own license.
