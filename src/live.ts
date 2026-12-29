import fs from 'node:fs';
import path from 'node:path';
import { parseGpt } from './image.js';

/** What the person sees while a step runs. Kept in memory only and sent about once a second. */
export interface Live {
  title: string;
  detail: string;
  /** When the current stage began, so the page can count the time itself. */
  since: number;
  /** "do" = the person has to do this one now. */
  stages: { label: string; state: 'todo' | 'active' | 'do' | 'done' }[];
  done?: number;
  total?: number;
  unit?: 'bytes' | 'items';
  /** What the bar counts, when the title does not say. */
  counting?: string;
  /** Bytes per second and seconds left. Absent until there is enough to go on. */
  rate?: number;
  eta?: number;
  /** Shown after `after` seconds in this stage: most likely fix first. */
  help?: { after: number; intro: string; steps: string[] };
  reminder?: string;
  warning?: string;
}

/** Speed over the last few minutes, so one slow or fast moment does not swing the estimate. */
export class Rate {
  private samples: { t: number; n: number }[] = [];
  constructor(private windowMs = 180_000, private minMs = 20_000) {}

  add(n: number, t = Date.now()): void {
    this.samples.push({ t, n });
    while (this.samples.length > 2 && t - this.samples[1].t >= this.windowMs) this.samples.shift();
  }
  perSecond(): number | undefined {
    const a = this.samples[0];
    const b = this.samples.at(-1);
    if (!a || !b || b.t - a.t < this.minMs || b.n <= a.n) return undefined;
    return ((b.n - a.n) * 1000) / (b.t - a.t);
  }
  left(total: number): number | undefined {
    const r = this.perSecond();
    return r && Math.max(0, (total - this.samples.at(-1)!.n) / r);
  }
}

/** How much of a dump is on disk, out of the sizes in the Tonal's own partition table. */
export function copied(dir: string): { done: number; total: number } | null {
  const gpt = path.join(dir, 'gpt.bin');
  const parts = fs.existsSync(gpt) ? parseGpt(fs.readFileSync(gpt)) : null;
  if (!parts) return null;
  let done = 0;
  let total = 0;
  for (const [name, bytes] of parts) {
    const f = path.join(dir, `${name}.bin`);
    total += bytes;
    if (fs.existsSync(f)) done += Math.min(fs.statSync(f).size, bytes);
  }
  return { done, total };
}

// mtkclient is written for phones: it repeats these every few seconds and none apply to a Tonal.
const HIDE = [
  /^Port - Hint:$/, /^Power off the phone before/, /^For brom mode, press/, /^For preloader mode, don't/, /^If it is already connected and on/,
  /^\.*(Preloader|DaHandler|DeviceClass|Port|DA_handler)?$/,
];
/** A log line as shown on screen, or null to leave it out. The file on disk always gets the original. */
export function tidy(line: string): string | null {
  const l = line.trim();
  if (HIDE.some((r) => r.test(l))) return null;
  if (/Status: (Handshake failed, retrying|Waiting for PreLoader VCOM)/.test(l)) return 'No Tonal on USB yet, still looking';
  return line;
}
