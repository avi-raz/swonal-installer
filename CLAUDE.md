# swonal-installer: decisions and traps

Public repo: no names, addresses or credentials.

- **The app carries everything** (`build/parts`, made by `scripts/fetch-parts.ts`, pinned in `src/parts.ts`), except
  adb, which Google's SDK terms do not let us redistribute. Setup copies the parts to `~/.swonal-installer/tools`
  because mtkclient writes beside itself and writing inside the app would break its signature.
- **pip never uses the network on the user's Mac.** It once failed there with "No route to host" while Node's downloads worked.
- **mtkclient exits 0 even when a write fails.** Only its `Wrote ... to sector` line counts as success.
- **Unmodified mtkclient cannot connect to a Tonal from a Mac** (`Sync error`; seen on a real one with 0.2.1). `scripts/fix-mtkclient.py`
  holds the runbook's fix, applied by `fetch-parts.ts`. Bump `rev` in `src/parts.ts` when it changes.
  "Handshake failed, retrying" with no "Detected ... device" line only means no Tonal is seen yet.
- **Magisk needs Linux.** `boot_patch.sh` runs in a small Lima VM. Do not set `BOOTMODE`: it changes the image.
- **The VM's socket path must stay under 104 characters**, so its instance name is one letter.
- **Everything inside is signed one by one** (innermost first). Node needs JIT, Python needs DYLD variables for
  libusb, limactl needs the virtualization entitlement; without them they fail only once signed.
- **Notarization looks inside .gz files too.** Lima's unsigned Mac guest agent got 0.2.0 refused, so `fetch-parts.ts` deletes it.
- **An interrupted backup is finished in place, in one connection** (`scripts/copy-tonal.py`; every mtkclient command needs its own power
  cycle, so compare and copy cannot be two commands). It re-reads samples of the big partitions first and writes nothing unless all match.
  The first MiB of `userdata` is always one of them: a normal startup rewrites the filesystem header there, so it gives a restart away.
  The last block with data in it is another: if anything went missing earlier, it is out of place. Not yet tried on a real Tonal.
- **mtkclient ignores data that arrives late** and keeps copying shifted bytes, then reports success (proven with `test/fake-copy.py`).
  `copy-tonal.py` replaces its file writer for every backup and stops at the gap. It only covers the "legacy" mode the MT8163 uses.
- **Progress comes first, the log is secondary.** `src/live.ts` holds what the screen shows; the backup's percentage is read off the disk
  against the Tonal's partition table, not from mtkclient's output. Steps that cannot be measured show elapsed time, never an invented
  percentage. `tidy()` hides mtkclient's phone advice on screen only; the file in `logs/` keeps every line.
- Never flash a Tonal without its owner present. Tests use stand-in tools and cannot reach a device.
- The version is in two places: `package.json` and `VERSION` in `src/state.ts`.
