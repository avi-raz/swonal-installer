import { spawn } from 'node:child_process';
import type { PhaseId, Store } from './state.js';

export interface RunResult {
  code: number;
  ok: boolean;
}

/** Spawn a command, stream every line into the phase log, resolve with the exit code. */
export function runStep(
  store: Store,
  phase: PhaseId,
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; label?: string } = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    const label = opts.label || `${cmd} ${args.join(' ')}`;
    store.log(phase, `$ ${label}`);
    const child = spawn(cmd, args, { cwd: opts.cwd, env: { ...process.env, ...opts.env } });
    const onData = (buf: Buffer) =>
      buf
        .toString()
        .split(/\r?\n/)
        .forEach((l) => {
          if (l.length) store.log(phase, l);
        });
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (e) => {
      store.log(phase, `! spawn error: ${e.message}`);
      resolve({ code: -1, ok: false });
    });
    child.on('close', (code) => {
      store.log(phase, `# exit ${code}`);
      resolve({ code: code ?? -1, ok: code === 0 });
    });
  });
}

/** Resolve a command to its path, or null. */
export function which(cmd: string): Promise<string | null> {
  return new Promise((res) => {
    const c = spawn('bash', ['-lc', `command -v ${cmd} || true`]);
    let o = '';
    c.stdout.on('data', (d) => (o += d));
    c.on('close', () => res(o.trim() || null));
  });
}

/** Run a one-off shell command, capture combined output. */
export function sh(command: string): Promise<{ code: number; out: string }> {
  return new Promise((res) => {
    const c = spawn('bash', ['-lc', command]);
    let o = '';
    c.stdout.on('data', (d) => (o += d));
    c.stderr.on('data', (d) => (o += d));
    c.on('close', (code) => res({ code: code ?? -1, out: o }));
  });
}
