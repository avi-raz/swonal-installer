import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import type { PhaseId, Store } from './state.js';

export interface RunResult {
  code: number;
  ok: boolean;
  out: string;
}

export class StoppedError extends Error {
  constructor() {
    super('Stopped by you.');
  }
}

let current: ChildProcess | null = null;
let stopping = false;
let abort = new AbortController();

export const beginRun = (): void => {
  stopping = false;
  abort = new AbortController();
};
/** Aborts downloads when the person presses Stop. */
export const stopSignal = (): AbortSignal => abort.signal;
export const checkStopped = (): void => {
  if (stopping) throw new StoppedError();
};

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    process.kill(-child.pid!, signal); // the whole group: scripts start adb, docker and so on
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ESRCH') console.error('could not stop the running command:', e);
  }
}

export function stopCurrent(): void {
  stopping = true;
  abort.abort();
  const child = current;
  if (!child?.pid) return;
  killGroup(child, 'SIGTERM');
  setTimeout(() => {
    if (current === child) killGroup(child, 'SIGKILL');
  }, 5000).unref();
}

/** End the running command because it cannot succeed any more. The step then reports why. */
export const endCurrent = (): void => {
  if (current?.pid) killGroup(current, 'SIGTERM');
};

export async function sleep(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 250) {
    checkStopped();
    await new Promise((r) => setTimeout(r, Math.min(left, 250)));
  }
  checkStopped();
}

/**
 * Run a command and stream its output into the phase log. Arguments go straight to the
 * program, never through a shell. A line ended by \r (a progress bar) or not ended at all
 * (a prompt) is shown live but does not flood the log file.
 */
export function runStep(
  store: Store,
  phase: PhaseId,
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; label?: string; onLine?: (line: string) => void; onProgress?: (line: string) => void } = {},
): Promise<RunResult> {
  checkStopped();
  return new Promise((resolve, reject) => {
    store.log(phase, `$ ${opts.label || [cmd, ...args].join(' ')}`);
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: { ...process.env, PYTHONUNBUFFERED: '1', ...opts.env },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    current = child;
    let out = '';
    const flushers: (() => void)[] = [];

    const attach = (stream: NodeJS.ReadableStream) => {
      let buf = '';
      let idle: NodeJS.Timeout | undefined;
      const line = (raw: string) => {
        const l = raw.replace(/\x1b\[[\d;]*m/g, ''); // color codes
        out = (out + l + '\n').slice(-200_000);
        store.log(phase, l);
        opts.onLine?.(l);
      };
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => {
        clearTimeout(idle);
        buf += chunk;
        const parts = buf.split(/(\r?\n|\r(?!\n|$))/);
        buf = parts.pop()!;
        for (let i = 0; i < parts.length; i += 2) {
          if (!parts[i].trim()) continue;
          if (parts[i + 1] === '\r') {
            store.progress(phase, parts[i]);
            opts.onProgress?.(parts[i]);
          }
          else line(parts[i]);
        }
        if (buf.trim()) idle = setTimeout(() => store.progress(phase, buf.trimEnd()), 500);
      });
      flushers.push(() => {
        clearTimeout(idle);
        if (buf.trim()) line(buf.trimEnd());
      });
    };
    attach(child.stdout!);
    attach(child.stderr!);

    let spawnError: Error | null = null;
    child.on('error', (e) => {
      spawnError = e;
      store.log(phase, `! could not start ${cmd}: ${e.message}`);
      if (!child.pid) {
        current = null;
        resolve({ code: -1, ok: false, out });
      }
    });
    child.on('close', (code) => {
      if (spawnError) return;
      flushers.forEach((f) => f());
      current = null;
      store.log(phase, `# exit ${code}`);
      if (stopping) reject(new StoppedError());
      else resolve({ code: code ?? -1, ok: code === 0, out });
    });
  });
}

/** Run a short command quietly and capture its output. No shell. */
export function run(cmd: string, args: string[], timeoutMs = 20_000, env: NodeJS.ProcessEnv = {}, cwd?: string): Promise<RunResult> {
  return new Promise((resolve) => {
    let out = '';
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs, env: { ...process.env, ...env }, cwd });
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('error', (e) => resolve({ code: -1, ok: false, out: e.message }));
    child.on('close', (code) => resolve({ code: code ?? -1, ok: code === 0, out: out.replace(/\r/g, '').trim() }));
  });
}
