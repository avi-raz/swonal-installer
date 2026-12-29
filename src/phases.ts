import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BOOT_SIZE, bootKind, dumpProblems, sha256File } from './image.js';
import { StoppedError, beginRun, checkStopped, endCurrent, run, runStep, sleep } from './runner.js';
import type { RunResult } from './runner.js';
import { ORDER, PHASE_META, STATE_DIR } from './state.js';
import { KIOSK_APK, MAGISK_APK, magiskPatch, MTK_DIR, mtkEnv, PYTHON, setUpTools, SWONAL_UI_DIR, toolsReady } from './tools.js';
import type { Check, PhaseId, PhaseStatus, Store } from './state.js';

const BACKUP_ROOT = process.env.SWONAL_BACKUP_DIR || path.join(os.homedir(), 'tonal-backup');
const PATCHER = path.join(SWONAL_UI_DIR, 'scripts', 'patch-tonal-boot.py');
const INSTALLER = path.join(SWONAL_UI_DIR, 'scripts', 'install-device.sh');
const ADB_KEY = path.join(os.homedir(), '.android', 'adbkey.pub');
const EXPECTED_FIRMWARE = '5.2.18.0';
const NEEDED_GB = 40;
const UPDATERS = ['com.innocomm.otaupdate', 'com.tonal.apkupdater', 'com.tonal.fieldservice'];

/** Ends a phase early with an explanation. */
class Halt extends Error {
  constructor(readonly status: PhaseStatus, message: string) {
    super(message);
  }
}
const blocked = (m: string) => new Halt('blocked', m);
const failed = (m: string) => new Halt('failed', m);
const waiting = (m: string) => new Halt('waiting', m);

export interface RunPayload {
  confirm?: unknown;
  safety?: unknown;
  recheck?: unknown;
}

/** Why a phase may not start now, or null. Enforced here, not only by a greyed-out button. */
export function refusal(store: Store, id: PhaseId, payload: RunPayload): string | null {
  const s = store.get();
  const meta = PHASE_META.find((m) => m.id === id)!;
  if (id !== 'preflight' && !toolsReady()) return 'Run "Set up this Mac" again: some of its files are missing or out of date.';
  for (const before of ORDER.slice(0, ORDER.indexOf(id))) {
    if (s.phases[before].status !== 'passed') return `Finish "${PHASE_META.find((m) => m.id === before)!.title}" first.`;
  }
  if (id === 'backup' && !payload.recheck && s.flashStartedAt) {
    return 'The Tonal has already been written to, so a new copy would not be your stock software. Your original backup is kept as it is.';
  }
  if (id === 'backup' && payload.recheck) return s.backup.lastDir ? null : 'There is no copy to check yet.';
  if (meta.safety.length && payload.safety !== true) return 'Tick every box first.';
  if (id === 'flash' && payload.confirm !== 'FLASH') return 'Type FLASH in capitals to confirm.';
  return null;
}

// --- set up ----------------------------------------------------------------

function freeGb(): number {
  let p = BACKUP_ROOT;
  while (!fs.existsSync(p)) p = path.dirname(p);
  const f = fs.statfsSync(p);
  return Math.floor((f.bavail * f.bsize) / 1024 ** 3);
}

async function preflight(store: Store): Promise<string> {
  if (process.platform !== 'darwin') throw blocked('This installer runs on a Mac.');
  if (process.arch !== 'arm64') throw blocked('This version needs a Mac with Apple Silicon (M1 or later).');
  const macos = (await run('sw_vers', ['-productVersion'])).out;
  const [major, minor = 0] = macos.split('.').map(Number);
  if (major < 13 || (major === 13 && minor < 5)) throw blocked(`This Mac has macOS ${macos}. Update it to 13.5 or later, then try again.`);
  store.setPhase('preflight', { checks: [] });
  const checks = await setUpTools(store);
  const gb = freeGb();
  checks.push({ id: 'disk', label: 'Free space', status: gb >= NEEDED_GB ? 'pass' : 'fail', detail: `${gb} GB free, ${NEEDED_GB} GB needed`, remedy: gb >= NEEDED_GB ? undefined : 'Free some space, then run Set up again.' });
  store.setPhase('preflight', { checks });
  const bad = checks.filter((c) => c.status === 'fail').map((c) => c.label);
  if (bad.length) throw failed(`Not ready yet: ${bad.join(', ')}.`);
  return 'This Mac has everything it needs.';
}

// --- mtkclient -------------------------------------------------------------

async function mtk(store: Store, phase: PhaseId, args: string[], working: string): Promise<RunResult> {
  args = [...args, '--serialport', 'DETECT']; // must come after the subcommand
  store.setPhase(phase, { summary: 'Waiting for the Tonal. Switch it on now.' });
  const r = await runStep(store, phase, PYTHON, ['mtk.py', ...args], {
    cwd: MTK_DIR,
    env: mtkEnv(),
    label: `mtk.py ${args.join(' ')}`,
    onLine: (l) => {
      if (/Sync error/.test(l)) endCurrent(); // comes before anything is read or written; it would wait forever
      else if (/Device detected/.test(l)) store.setPhase(phase, { summary: 'Connected. Do not switch the Tonal off.' });
      else if (/Dumping partition/.test(l)) store.setPhase(phase, { summary: working });
    },
  });
  if (/Sync error/i.test(r.out)) throw failed('The Mac and the Tonal lost step while connecting ("Sync error"). Nothing was read or written. Switch the Tonal off, wait 10 seconds, try another USB port, and start again.');
  return r;
}

const restoreHint = (store: Store) =>
  `To go back to stock, run this in Terminal and switch the Tonal on: cd "${MTK_DIR}" && DYLD_LIBRARY_PATH="${mtkEnv().DYLD_LIBRARY_PATH}" "${PYTHON}" mtk.py w boot "${path.join(store.get().backup.dir!, 'boot.bin')}" --serialport DETECT`;

// --- backup ----------------------------------------------------------------

async function backup(store: Store, payload: RunPayload): Promise<string> {
  let dir: string;
  if (payload.recheck) {
    dir = store.get().backup.lastDir!;
    store.log('backup', `Checking the existing copy in ${dir}`);
  } else {
    if (freeGb() < NEEDED_GB) throw blocked(`Only ${freeGb()} GB is free and a backup needs ${NEEDED_GB} GB.`);
    // Every run gets its own new folder, so no run can ever overwrite an earlier backup.
    dir = path.join(BACKUP_ROOT, `dump-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    fs.mkdirSync(dir, { recursive: true });
    store.patchState({ backup: { ...store.get().backup, lastDir: dir } });
    const r = await mtk(store, 'backup', ['rl', dir], 'Copying. Leave the Tonal and the cable alone.');
    if (!r.ok) throw failed('The copy did not finish. Switch the Tonal off, check the cable, close any virtual machines, wait 10 seconds and start again. Earlier backups are untouched.');
  }

  store.setPhase('backup', { summary: 'Switch the Tonal off now. Checking the copy, which takes a few minutes.' });
  const problems = dumpProblems(dir);
  problems.forEach((p) => store.log('backup', `! ${p}`));
  if (problems.length) throw failed(`The copy is not complete: ${problems.slice(0, 3).join('; ')}${problems.length > 3 ? `; and ${problems.length - 3} more in the log` : ''}. Start a new backup.`);

  const kind = bootKind(fs.readFileSync(path.join(dir, 'boot.bin')));
  if (kind === 'invalid') throw failed('boot.bin is not an Android boot image, so this copy cannot be trusted. Start a new backup.');
  if (kind === 'patched') throw failed('This Tonal already has a patched boot image, so this copy is not stock and cannot take you back to it. Use your original backup.');
  if (kind === 'unknown') store.log('backup', 'Note: could not read inside boot.bin to confirm that it is stock.');

  const files = [];
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.bin')).sort()) {
    checkStopped();
    const file = path.join(dir, name);
    const sha256 = await sha256File(file);
    files.push({ name, bytes: fs.statSync(file).size, sha256 });
    store.log('backup', `${sha256.slice(0, 12)}  ${name}`);
  }
  fs.writeFileSync(path.join(dir, 'SHA256SUMS'), files.map((f) => `${f.sha256}  ${f.name}\n`).join(''));

  const bootSha = files.find((f) => f.name === 'boot.bin')!.sha256;
  const changed = bootSha !== store.get().backup.bootSha;
  store.patchState({ backup: { dir, lastDir: dir, verified: true, bootSha, files } });
  if (changed && !store.get().flashStartedAt) {
    store.patchState({ patch: { outputPath: null, outputSha: null } });
    store.resetPhase('patch');
  }
  return `${files.length} files copied and checked. Copy ${dir} to a second drive before you flash.`;
}

/** The stock image must still be the one that was verified. */
async function requireBackup(store: Store): Promise<string> {
  const b = store.get().backup;
  const boot = b.dir ? path.join(b.dir, 'boot.bin') : '';
  if (!b.verified || !fs.existsSync(boot)) throw blocked('The checked backup cannot be found. Reconnect the drive it is on, or back up again.');
  if ((await sha256File(boot)) !== b.bootSha) throw blocked(`boot.bin in ${b.dir} has changed since it was checked. Restore it from your second copy.`);
  return boot;
}

// --- patch -----------------------------------------------------------------

async function patch(store: Store): Promise<string> {
  const boot = await requireBackup(store);
  if (!fs.existsSync(ADB_KEY)) await runStep(store, 'patch', 'adb', ['start-server']);
  if (!fs.existsSync(ADB_KEY)) throw blocked(`This Mac has no ADB key at ${ADB_KEY}, so the Tonal would refuse to talk to it.`);

  const work = path.join(path.dirname(boot), 'patch-work');
  fs.mkdirSync(work, { recursive: true });
  const magisk = path.join(work, 'magisk_patched.img');
  const out = path.join(work, 'magisk_patched_adb.img');
  for (const stale of [magisk, out]) fs.rmSync(stale, { force: true });
  store.patchState({ patch: { outputPath: null, outputSha: null } });
  fs.copyFileSync(boot, path.join(work, 'boot.bin'));

  if (!(await magiskPatch(store, work)) || !fs.existsSync(magisk)) throw failed('Magisk could not patch the image. The log below says why. The Tonal has not been touched.');
  const r2 = await runStep(store, 'patch', PYTHON, [PATCHER, '--input', magisk, '--output', out], { label: 'patch-tonal-boot.py' });
  if (!r2.ok || !fs.existsSync(out)) throw failed('Adding ADB access to the image failed. The log below says why. The Tonal has not been touched.');

  const bytes = fs.statSync(out).size;
  if (bytes !== BOOT_SIZE) throw failed(`The image is ${bytes} bytes and must be exactly ${BOOT_SIZE}. Do not flash it.`);
  const outputSha = await sha256File(out);
  store.patchState({ patch: { outputPath: out, outputSha } });
  return `Image ready (sha256 ${outputSha.slice(0, 12)}). Nothing has been written to the Tonal.`;
}

// --- flash -----------------------------------------------------------------

async function flash(store: Store): Promise<string> {
  await requireBackup(store);
  const { outputPath, outputSha } = store.get().patch;
  if (!outputPath || !fs.existsSync(outputPath)) throw blocked('The patched image is missing. Build it again.');
  if ((await sha256File(outputPath)) !== outputSha) throw blocked('The patched image has changed since it was built. Build it again.');

  store.patchState({ flashStartedAt: store.get().flashStartedAt ?? new Date().toISOString() });
  store.log('flash', restoreHint(store));
  const r = await mtk(store, 'flash', ['w', 'boot', outputPath], 'Writing. Do not switch the Tonal off.');
  // mtkclient exits 0 even when the write failed, so only its own "Wrote" line counts.
  if (!r.ok || !/^Wrote .+ to sector \d+/m.test(r.out) || /Failed to write/.test(r.out)) {
    throw failed(`The write was not confirmed. Switch the Tonal off, then run Flash again before using it. ${restoreHint(store)}`);
  }
  return 'Image written. Switch the Tonal off, wait 10 seconds, then switch it on and let it start normally. Leave the USB cable connected.';
}

// --- adb helpers -----------------------------------------------------------

/** Android 6's adb shell always exits 0, so callers must read the output. */
const shell = async (serial: string, command: string, timeout?: number) => (await run('adb', ['-s', serial, 'shell', command], timeout)).out;
const online = async (serial: string) => {
  const r = await run('adb', ['-s', serial, 'get-state']);
  return r.ok && r.out === 'device'; // "error: device not found" also contains "device"
};
const hasRoot = async (serial: string) => (await shell(serial, 'su -c id')).includes('uid=0(root)');
const hasPackage = async (serial: string, pkg: string) => (await shell(serial, `pm path ${pkg}`)).includes('package:');

async function requireTonal(serial: string): Promise<void> {
  if (!/com\.tonal\.|com\.riptlabs\./.test(await shell(serial, 'pm list packages'))) {
    throw blocked('The connected Android device is not a Tonal. Unplug any phone or tablet and try again.');
  }
}

async function connect(store: Store, phase: PhaseId, target: string, tries = 1): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    if (i) await sleep(3000);
    await runStep(store, phase, 'adb', ['connect', target]);
    if (await online(target)) {
      store.patchState({ device: { ...store.get().device, adbConnected: true } });
      return true;
    }
  }
  store.patchState({ device: { ...store.get().device, adbConnected: false } });
  return false;
}

async function requireTarget(store: Store, phase: PhaseId): Promise<string> {
  const { target } = store.get().device;
  if (!target) throw waiting('Enter the address of the Tonal first.');
  if (!(await connect(store, phase, target, 3))) throw waiting(`The Tonal is not answering at ${target}. Check that it is on and on the same Wi-Fi. If macOS asked about finding devices on your network, allow it in System Settings > Privacy & Security > Local Network. Then try again.`);
  await requireTonal(target);
  if (!(await hasRoot(target))) throw blocked('The Tonal answers but root access is off. Run First boot again.');
  return target;
}

// --- first boot ------------------------------------------------------------

async function firstboot(store: Store): Promise<string> {
  const listed = await run('adb', ['devices']);
  const usb = listed.out
    .split('\n')
    .map((l) => l.split('\t'))
    .filter(([serial, st]) => st && !serial.includes(':') && !serial.startsWith('emulator-'));
  if (usb.length > 1) throw waiting('More than one Android device is connected by USB. Unplug everything except the Tonal, then try again.');
  let serial: string;
  if (usb.length) {
    if (usb[0][1] === 'unauthorized') throw waiting('On the Tonal, tick "Always allow from this computer" and tap OK. If nothing is on screen, switch it off and on once. Then try again.');
    if (usb[0][1] !== 'device') throw waiting('The Tonal is connected but not ready. Give it a minute to finish starting, then try again.');
    serial = usb[0][0];
  } else {
    const { target } = store.get().device; // already on Wi-Fi from an earlier try
    if (!target || !(await connect(store, 'firstboot', target))) throw waiting('No Tonal found over USB. Switch it on, wait for it to start, check the USB cable, then try again.');
    serial = target;
  }
  await requireTonal(serial);
  store.log('firstboot', 'Tonal found.');

  if (!(await shell(serial, "su -c 'ls /data/adb/magisk'")).includes('util_functions.sh')) {
    const r = await runStep(store, 'firstboot', 'adb', ['-s', serial, 'install', '-r', MAGISK_APK]);
    if (!r.out.includes('Success')) throw failed('The Magisk app did not install. The log below says why.');
    await runStep(store, 'firstboot', 'adb', ['-s', serial, 'shell', 'am start -n com.topjohnwu.magisk/.ui.MainActivity']);
    throw waiting('On the Tonal, Magisk shows "Requires Additional Setup". Tap OK. It restarts by itself. When it is back on, press the button again.');
  }
  if (!(await hasRoot(serial))) throw waiting('Root access is not allowed yet. On the Tonal, open Magisk, then Superuser, switch Shell on, and try again.');

  // An update would replace the patched boot image.
  const present = (await shell(serial, 'pm list packages')).split('\n').map((l) => l.replace('package:', '').trim());
  const updaters = UPDATERS.filter((p) => present.includes(p));
  for (const p of updaters) await runStep(store, 'firstboot', 'adb', ['-s', serial, 'shell', `su -c 'pm disable ${p}'`]);
  const off = (await shell(serial, "su -c 'pm list packages -d'")).split('\n').map((l) => l.replace('package:', '').trim());
  const stillOn = updaters.filter((p) => !off.includes(p));
  if (stillOn.length) throw failed(`Could not turn off these Tonal updaters: ${stillOn.join(', ')}.`);
  store.log('firstboot', updaters.length ? 'Tonal updates are off.' : 'No Tonal updaters were found.');

  const ip = (await shell(serial, 'ip -4 addr show wlan0')).match(/inet (\d+\.\d+\.\d+\.\d+)/)?.[1];
  if (!ip) throw waiting('The Tonal is not on Wi-Fi. Connect it in its settings, then try again.');
  const target = `${ip}:5555`;
  if (!(await connect(store, 'firstboot', target))) {
    // Restarting adbd cuts off the shell that asked for it, so it has to run detached.
    const script = path.join(STATE_DIR, 'wifi-adb.sh');
    fs.writeFileSync(script, 'setprop service.adb.tcp.port 5555\nstop adbd\nsleep 2\nstart adbd\n');
    await runStep(store, 'firstboot', 'adb', ['-s', serial, 'push', script, '/data/local/tmp/wifi-adb.sh']);
    await runStep(store, 'firstboot', 'adb', ['-s', serial, 'shell', "su -c 'nohup sh /data/local/tmp/wifi-adb.sh >/dev/null 2>&1 &'"]);
    await sleep(4000);
    if (!(await connect(store, 'firstboot', target, 6))) throw failed(`Wi-Fi access did not come up at ${target}. Check that this Mac is on the same network and that System Settings > Privacy & Security > Local Network allows this app, then try again.`);
  }
  if (!(await hasRoot(target))) throw failed('The Tonal answers over Wi-Fi but without root access.');
  store.patchState({ device: { ...store.get().device, target, adbConnected: true } });
  return `Root works, Tonal updates are off, and the Tonal answers at ${target}. You can unplug the USB cable from this Mac.`;
}

// --- install ---------------------------------------------------------------

async function install(store: Store): Promise<string> {
  const target = await requireTarget(store, 'install');
  const pass = (label: string, extra: string[]) =>
    runStep(store, 'install', 'bash', [INSTALLER, '--target', target, '--kiosk-apk', KIOSK_APK, ...extra], { label });

  const r1 = await pass('install-device.sh, part 1 of 2: apps', ['--skip-librespot', '--skip-daemon']);
  if (!r1.ok) throw failed('Installing the apps failed. The log below says why.');
  // install-device.sh only warns when an app fails to install, so check.
  for (const pkg of ['com.swonal.kiosk', 'com.termux']) {
    if (!(await hasPackage(target, pkg))) throw failed(`${pkg} is not on the Tonal after installing. The log below says why.`);
  }

  // Termux unpacks itself the first time it opens, and part 2 needs that finished.
  const ready = async () => (await shell(target, "su -c 'ls /data/data/com.termux/files/usr/bin/pkg'")).trim() === '/data/data/com.termux/files/usr/bin/pkg';
  if (!(await ready())) {
    await runStep(store, 'install', 'adb', ['-s', target, 'shell', 'am start -n com.termux/.app.TermuxActivity']);
    store.log('install', 'Waiting for Termux to unpack itself.');
    let ok = false;
    for (let i = 0; i < 30 && !ok; i++) {
      await sleep(3000);
      ok = await ready();
    }
    if (!ok) throw waiting('Termux has not finished setting up. Open it on the Tonal, wait for a prompt, then try again.');
    await sleep(5000);
  }

  const r2 = await pass('install-device.sh, part 2 of 2: daemon', ['--skip-apks']);
  if (!r2.ok) throw failed('Installing the daemon failed. The log below says why.');
  return 'Installed. Now switch the Tonal off at its power switch, wait 10 seconds, and switch it on again. After a minute, run Verify.';
}

// --- verify ----------------------------------------------------------------

async function verify(store: Store): Promise<string> {
  const target = await requireTarget(store, 'verify');

  // A standard install only listens on the Tonal itself, so go through adb instead of the network.
  const fwd = await run('adb', ['-s', target, 'forward', 'tcp:0', 'tcp:8765']);
  const port = fwd.out.match(/^\d+$/m)?.[0];
  if (!fwd.ok || !port) throw failed(`Could not open a connection to the daemon: ${fwd.out}`);
  let health: Record<string, unknown> | null = null;
  try {
    for (let i = 0; i < 5 && !health; i++) {
      if (i) await sleep(3000);
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(5000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        health = (await res.json()) as Record<string, unknown>;
      } catch (e) {
        store.log('verify', `No answer yet: ${(e as Error).message}`);
      }
    }
  } finally {
    await run('adb', ['-s', target, 'forward', '--remove', `tcp:${port}`]);
  }

  const bootLog = await shell(target, "su -c 'grep -a service.d /cache/magisk.log'");
  const startedAtBoot = bootLog.includes('exec [98-swonal-daemon.sh]');
  if (!health) {
    throw startedAtBoot
      ? failed('The boot script ran but the daemon does not answer. On the Tonal, /data/swonal/daemon.log says why.')
      : failed('The daemon does not answer and its boot script did not run. Restart the Tonal, wait a minute and try again. If it still fails, run First boot again to check Magisk.');
  }
  store.log('verify', JSON.stringify(health, null, 2));
  const { firmware_version: fw, firmware_verified_by: by, firmware_problem: problem } = health;
  store.patchState({ device: { ...store.get().device, firmware: typeof fw === 'string' ? fw : null } });

  if (health.mock_mode) throw failed('The daemon is running in practice mode, not on the real motor.');
  if (fw && fw !== EXPECTED_FIRMWARE) throw failed(`The motor firmware is ${fw}, not the tested ${EXPECTED_FIRMWARE}. Do not use the motor.`);
  if (health.status !== 'ok') throw failed(`The daemon reports status "${health.status}". Do not use the motor.`);
  if (!startedAtBoot) throw waiting('The daemon works, but it has not been through a restart. Switch the Tonal off, wait 10 seconds, switch it on, wait a minute and verify again. Do not use the motor until this passes.');
  if (!fw || by === 'none') throw waiting(`The motor firmware is not confirmed yet${problem ? ` (${problem})` : ''}. Switch the Tonal off, wait 10 seconds, switch it on, wait a minute and verify again. Do not use the motor until this passes.`);
  return `All good. The daemon started by itself after a restart and the motor firmware is ${fw}.`;
}

// --- runner ----------------------------------------------------------------

const PHASES: Record<PhaseId, (store: Store, payload: RunPayload) => Promise<string>> = { preflight, backup, patch, flash, firstboot, install, verify };

export async function runPhase(store: Store, id: PhaseId, payload: RunPayload = {}): Promise<void> {
  beginRun();
  store.patchState({ activePhase: id, lastError: null });
  store.setPhase(id, { status: 'running', summary: '', startedAt: new Date().toISOString(), endedAt: undefined });
  store.log(id, `=== ${id} started ===`);
  // A Mac that falls asleep drops the USB link halfway through a three hour copy.
  const awake = spawn('caffeinate', ['-i', '-m', '-w', String(process.pid)], { stdio: 'ignore' });
  awake.on('error', (e) => store.log(id, `! could not keep the Mac awake: ${e.message}`));
  let status: PhaseStatus = 'passed';
  let summary: string;
  try {
    summary = await PHASES[id](store, payload);
  } catch (e) {
    const err = e as Error;
    status = err instanceof Halt ? err.status : 'failed';
    summary = err.message;
    if (err instanceof StoppedError) summary = id === 'flash' ? 'Stopped. If writing had begun, the boot image may be incomplete: run Flash again before using the Tonal.' : 'Stopped.';
    else if (!(err instanceof Halt)) {
      summary = `Unexpected error: ${err.message}`;
      store.log(id, `! ${err.stack}`);
    }
  }
  awake.kill();
  store.setPhase(id, { status, summary, endedAt: new Date().toISOString() });
  store.log(id, `=== ${id} ${status}: ${summary}`);
  store.patchState({ activePhase: null, lastError: status === 'failed' || status === 'blocked' ? `${id}: ${summary}` : null });
}
