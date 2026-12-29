// Everything that can be proven without a Tonal. The real tools are swapped for small stand-ins that
// only write dummy files, so nothing here can reach a device.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { BOOT_SIZE, bootKind, dumpProblems, parseGpt, partialCopy, sha256File } from '../src/image.js';
import { copied, Rate, tidy } from '../src/live.js';
import { PARTS, stamp } from '../src/parts.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swonal-'));
const PORT = 4797;
const tools = path.join(dir, 'tools');
const file = (...p: string[]) => path.join(dir, ...p);
let server: ChildProcess;

function gpt(parts: [string, number][]): Buffer {
  const b = Buffer.alloc(34 * 512);
  b.write('EFI PART', 512, 'latin1');
  b.writeBigUInt64LE(2n, 512 + 72);
  b.writeUInt32LE(128, 512 + 80);
  b.writeUInt32LE(128, 512 + 84);
  let lba = 1024n;
  parts.forEach(([name, bytes], i) => {
    const e = 1024 + i * 128;
    b.fill(1, e, e + 16);
    b.writeBigUInt64LE(lba, e + 32);
    lba += BigInt(bytes / 512);
    b.writeBigUInt64LE(lba - 1n, e + 40);
    b.write(name, e + 56, 'utf16le');
  });
  return b;
}

const call = (method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: any }> =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, method, path: url, headers: { host: `localhost:${PORT}`, 'content-type': 'application/json', ...headers } }, (res) => {
      let s = '';
      res.on('data', (d) => (s += d)).on('end', () => resolve({ status: res.statusCode!, json: s.startsWith('{') ? JSON.parse(s) : s }));
    });
    req.on('error', reject).end(body === undefined ? undefined : JSON.stringify(body));
  });
const state = async () => (await call('GET', '/api/state')).json.state;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function run(id: string, body: object = {}) {
  const r = await call('POST', `/api/run/${id}`, { safety: true, ...body });
  assert.equal(r.status, 200, r.json.error);
  for (;;) {
    await wait(100);
    const s = await state();
    if (!s.activePhase) return s;
  }
}
async function startServer() {
  server = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    env: { ...process.env, PORT: String(PORT), SWONAL_STATE_DIR: file('state'), SWONAL_TOOLS_DIR: tools, SWONAL_BACKUP_DIR: file('backup') },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((r) => server.stdout!.once('data', r));
}
const stopServer = () => new Promise((r) => (server.once('exit', r), server.kill('SIGKILL')));
const mode = (m: string) => fs.writeFileSync(path.join(tools, 'mtkclient', 'mode'), m);
const editState = (f: (s: any) => void) => {
  const p = file('state', 'state.json');
  const s = JSON.parse(fs.readFileSync(p, 'utf8'));
  f(s);
  fs.writeFileSync(p, JSON.stringify(s));
};

before(async () => {
  for (const p of PARTS) {
    fs.mkdirSync(path.join(tools, p.id), { recursive: true });
    fs.writeFileSync(path.join(tools, p.id, '.installed'), stamp(p));
  }
  fs.mkdirSync(path.join(tools, 'python', 'bin'), { recursive: true });
  fs.symlinkSync(execFileSync('/usr/bin/which', ['python3'], { encoding: 'utf8' }).trim(), path.join(tools, 'python', 'bin', 'python3.12'));
  execFileSync('python3', ['test/fake-boot.py', file('stock.img')]);
  fs.writeFileSync(file('gpt.bin'), gpt([['boot', BOOT_SIZE], ['metadata', 4096]]));
  fs.writeFileSync(file('big-gpt.bin'), gpt([['boot', BOOT_SIZE], ['metadata', 4096], ['userdata', 200 << 20]]));
  fs.writeFileSync(path.join(tools, 'mtkclient', 'mtk.py'), `
import sys, time, shutil, os
mode = open('mode').read()
print('Status: Waiting for PreLoader VCOM', end='')
time.sleep(1)
print(); print('Device detected :)')
if mode == 'hang': time.sleep(60)
if mode == 'sync':
    print('Preloader - \\x1b[31mSync error. Please power off the device and retry.\\x1b[0m'); time.sleep(60)
if sys.argv[1] == 'rl' and mode in ('cut', 'rest', 'changed'):
    d = sys.argv[2]; again = os.environ.get('SWONAL_CONTINUE')
    if mode == 'changed': os._exit(4)
    if mode == 'rest':
        assert again and os.path.getsize(d + '/userdata.bin') == 120 << 20
        print('Earlier copy matches the Tonal (9 samples). Continuing.')
        open(d + '/metadata.bin', 'wb').write(b'm' * 4096); os.truncate(d + '/userdata.bin', 200 << 20); sys.exit(0)
    assert not again
    shutil.copy(${JSON.stringify(file('big-gpt.bin'))}, d + '/gpt.bin'); shutil.copy(${JSON.stringify(file('stock.img'))}, d + '/boot.bin')
    open(d + '/userdata.bin', 'wb').truncate(120 << 20); os._exit(1)
if sys.argv[1] == 'rl':
    d = sys.argv[2]
    shutil.copy(${JSON.stringify(file('gpt.bin'))}, d); shutil.copy(${JSON.stringify(file('stock.img'))}, d + '/boot.bin')
    open(d + '/metadata.bin', 'wb').write(b'm' * (100 if mode == 'short' else 4096))
else:
    print(('Failed to write' if mode == 'writefail' else 'Wrote') + ' x.img to sector 2048 with sector count 32768.')
sys.exit(0)
`);
  await startServer();
});
after(async () => {
  await stopServer();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('hashes files over 2 GiB', async () => {
  fs.closeSync(fs.openSync(file('big'), 'w'));
  fs.truncateSync(file('big'), 3 * 1024 ** 3);
  const want = execFileSync('shasum', ['-a', '256', file('big')], { encoding: 'utf8' }).slice(0, 64);
  assert.equal(await sha256File(file('big')), want);
  fs.rmSync(file('big'));
});

test('reads the partition table and tells stock from patched', () => {
  assert.deepEqual([...parseGpt(fs.readFileSync(file('gpt.bin')))!], [['boot', BOOT_SIZE], ['metadata', 4096]]);
  assert.equal(parseGpt(Buffer.alloc(4096)), null);
  assert.equal(bootKind(fs.readFileSync(file('stock.img'))), 'stock');
  assert.equal(bootKind(Buffer.alloc(BOOT_SIZE)), 'invalid');
  assert.deepEqual(dumpProblems(file('nowhere')), ['boot.bin is missing']);
});

test('only answers its own page, on this Mac', async () => {
  assert.equal((await call('GET', '/api/state', undefined, { host: 'evil.example' })).status, 403);
  assert.equal((await call('POST', '/api/run/backup', {}, { origin: 'http://evil.example' })).status, 403);
  assert.equal((await call('POST', '/api/run/backup', {}, { 'content-type': 'text/plain' })).status, 415);
  const lan = Object.values(os.networkInterfaces()).flat().find((i) => i!.family === 'IPv4' && !i!.internal);
  if (lan) await assert.rejects(new Promise((ok, no) => http.get({ host: lan.address, port: PORT, timeout: 2000 }, ok).on('error', no)));
});

test('refuses addresses that are not addresses', async () => {
  for (const target of ['1.2.3.4; touch x', '-s', '$(id)', 'a b']) assert.equal((await call('POST', '/api/target', { target })).status, 400);
  await call('POST', '/api/target', { target: '192.168.1.50' });
  assert.equal((await state()).device.target, '192.168.1.50:5555');
});

test('steps cannot be skipped, even without the page', async () => {
  assert.equal((await call('POST', '/api/run/flash', { safety: true, confirm: 'FLASH' })).status, 400);
  await stopServer();
  editState((s) => (s.phases.preflight.status = 'passed'));
  await startServer();
  assert.match((await call('POST', '/api/run/backup', {})).json.error, /Tick every box/);
});

let first = '';
test('a full backup passes and a short one does not', async () => {
  mode('short');
  let s = await run('backup');
  assert.equal(s.phases.backup.status, 'failed');
  assert.match(s.phases.backup.summary, /metadata.bin is 100 bytes, expected 4096/);
  assert.equal(s.backup.verified, false);
  mode('ok');
  s = await run('backup');
  assert.equal(s.phases.backup.status, 'passed', s.phases.backup.summary);
  first = s.backup.dir;
  execFileSync('shasum', ['-a', '256', '-c', 'SHA256SUMS'], { cwd: first, stdio: 'ignore' });
});

test('another run never touches an earlier backup', async () => {
  const sum = await sha256File(path.join(first, 'boot.bin'));
  mode('short');
  const s = await run('backup');
  assert.equal(s.phases.backup.status, 'failed');
  assert.equal(s.backup.dir, first);
  const again = await run('backup', { recheck: true });
  assert.equal(again.phases.backup.status, 'passed');
  assert.equal(again.backup.dir, first);
  assert.equal(await sha256File(path.join(first, 'boot.bin')), sum);
});

test('an interrupted copy can be continued, also after closing the app', async () => {
  assert.match((await call('POST', '/api/run/backup', { safety: true, resume: true })).json.error, /no unfinished copy/);
  mode('cut');
  let s = await run('backup');
  assert.equal(s.phases.backup.status, 'failed');
  assert.deepEqual(s.backup.partial, { done: BOOT_SIZE + (120 << 20), total: BOOT_SIZE + 4096 + (200 << 20) });
  const half = s.backup.lastDir;
  await stopServer();
  editState((st) => delete st.backup.partial); // as saved by 0.2 and 0.3
  await startServer();
  assert.ok((await state()).backup.partial);
  mode('rest');
  s = await run('backup', { resume: true });
  assert.equal(s.phases.backup.status, 'passed', s.phases.backup.summary);
  assert.equal(s.backup.dir, half);
  assert.equal(s.backup.partial, null);
});

test('a copy the Tonal no longer matches is never offered again', async () => {
  mode('cut');
  await run('backup');
  mode('changed');
  const s = await run('backup', { resume: true });
  assert.equal(s.phases.backup.status, 'failed');
  assert.match(s.phases.backup.summary, /has changed since the first part was copied/);
  assert.equal(s.backup.partial, null);
  assert.equal(partialCopy(s.backup.lastDir), null);
  assert.equal(s.backup.verified, true); // the earlier good backup still counts
  assert.equal((await call('POST', '/api/run/backup', { safety: true, resume: true })).status, 400);
});

test('Stop works, and a restart does not leave a step stuck', async () => {
  mode('hang');
  await call('POST', '/api/run/backup', { safety: true });
  await wait(1500);
  await call('POST', '/api/stop', {});
  await wait(800);
  let s = await state();
  assert.equal(s.activePhase, null);
  assert.match(s.phases.backup.summary, /^Stopped\. Nothing on the Tonal was changed/);
  await call('POST', '/api/run/backup', { safety: true });
  await wait(500);
  await stopServer();
  await startServer();
  s = await state();
  assert.equal(s.activePhase, null);
  assert.equal(s.phases.backup.status, 'failed');
  assert.ok((await call('GET', '/api/log/backup')).json.lines.length > 0);
});

test('a sync error ends the step at once and says so', async () => {
  mode('sync');
  const started = Date.now();
  const s = await run('backup');
  assert.equal(s.phases.backup.status, 'failed');
  assert.match(s.phases.backup.summary, /Sync error.*Nothing was read or written/);
  assert.equal(s.phases.backup.fix.length, 3);
  assert.ok(Date.now() - started < 10_000);
  assert.ok((await call('GET', '/api/log/backup')).json.lines.includes('Preloader - Sync error. Please power off the device and retry.'));
});

const bundled = 'build/parts/mtkclient';
test('the bundled mtkclient connects to a pretend Tonal', { skip: !fs.existsSync(bundled) && 'run npm run parts first' }, () => {
  for (const c of ['normal', 'slow', 'stale', 'already', 'lost']) {
    const out = execFileSync('build/parts/python/bin/python3.12', ['-B', 'test/fake-tonal.py', bundled, c], { encoding: 'utf8' });
    assert.match(out, c === 'lost' ? /can reconnect/ : /first command ok/, `${c}: ${out}`);
  }
});

test('continuing gives an exact copy, or refuses', { skip: !fs.existsSync(bundled) && 'run npm run parts first' }, () => {
  const copy = (c: string) => execFileSync('build/parts/python/bin/python3.12', ['-B', 'test/fake-copy.py', bundled, c], { encoding: 'utf8' });
  assert.match(copy('fresh'), /identical: True/);
  for (const c of ['cut', 'late']) assert.match(copy(c), /prefix good: True[^]*exit 0 Earlier.*identical: True/, c);
  assert.match(copy('shifted'), /exit 4 Cannot continue/);
  assert.match(copy('booted'), /exit 4 Cannot continue.*untouched: True/);
  assert.match(copy('small'), /identical: True/);
});

test('a failed write is never reported as a success', async () => {
  mode('ok');
  let s = await run('backup');
  const image = file('patched.img');
  fs.copyFileSync(file('stock.img'), image);
  const sha = await sha256File(image);
  await stopServer();
  editState((st) => {
    st.phases.patch.status = 'passed';
    st.patch = { outputPath: image, outputSha: sha };
  });
  await startServer();
  assert.match((await call('POST', '/api/run/flash', { safety: true, confirm: 'flash' })).json.error, /capitals/);
  mode('writefail'); // the real tool also exits 0 here
  s = await run('flash', { confirm: 'FLASH' });
  assert.equal(s.phases.flash.status, 'failed');
  assert.match(s.phases.flash.summary, /not confirmed/);
  mode('ok');
  s = await run('flash', { confirm: 'FLASH' });
  assert.equal(s.phases.flash.status, 'passed', s.phases.flash.summary);
});

test('no new backup once the Tonal has been written to', async () => {
  assert.match((await call('POST', '/api/run/backup', { safety: true })).json.error, /would not be your stock software/);
});

test('refuses an image that changed after it was built', async () => {
  fs.appendFileSync(file('patched.img'), 'x');
  const s = await run('flash', { confirm: 'FLASH' });
  assert.equal(s.phases.flash.status, 'blocked');
  assert.match(s.phases.flash.summary, /changed since it was built/);
});

test('time left comes from recent speed, and waits for enough data', () => {
  const r = new Rate(60_000, 20_000);
  r.add(0, 0);
  r.add(10_000_000, 5_000);
  assert.equal(r.left(100e6), undefined);
  for (let t = 10; t <= 600; t += 10) r.add(t * 3e6, t * 1000); // 3 MB/s
  assert.equal(Math.round(r.perSecond()!), 3e6);
  assert.equal(Math.round(r.left(30e9)!), (30e9 - 1.8e9) / 3e6);
});

test('progress is measured against the partition table', () => {
  const d = file('partial');
  fs.mkdirSync(d);
  assert.equal(copied(d), null);
  fs.copyFileSync(file('gpt.bin'), path.join(d, 'gpt.bin'));
  fs.writeFileSync(path.join(d, 'boot.bin'), Buffer.alloc(1000));
  assert.deepEqual(copied(d), { done: 1000, total: BOOT_SIZE + 4096 });
});

test('phone advice is hidden on screen but real messages are not', () => {
  for (const l of ['Port - Hint:', 'Power off the phone before connecting.', '...........', '..........Preloader']) assert.equal(tidy(l), null);
  assert.equal(tidy('Preloader - [LIB]: Status: Handshake failed, retrying...'), 'No Tonal on USB yet, still looking');
  for (const l of ['Preloader - [LIB]: Sync error. Please power off the device and retry.', 'DeviceClass - Detected 0xe8d:0x2000 device at: /dev/cu.usbmodem112400']) assert.equal(tidy(l), l);
});
