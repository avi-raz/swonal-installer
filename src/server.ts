import express from 'express';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { refusal, runPhase } from './phases.js';
import type { RunPayload } from './phases.js';
import { stopCurrent } from './runner.js';
import { ORDER, PHASE_META, STATE_DIR, Store } from './state.js';
import type { PhaseId } from './state.js';

let port = Number(process.env.PORT || 4777); // 0 = any free one, which is what the app uses
const HOST = '127.0.0.1'; // this page can flash a machine: never listen on the network
const store = new Store();

/** Only this page may talk to the server: blocks other websites, and DNS names pointed at 127.0.0.1. */
function trusted(req: IncomingMessage): boolean {
  const hosts = [`localhost:${port}`, `127.0.0.1:${port}`];
  if (!hosts.includes(req.headers.host ?? '')) return false;
  const { origin } = req.headers;
  return origin === undefined || hosts.some((h) => origin === `http://${h}`);
}

const app = express();
app.use((req, res, next) => {
  if (!trusted(req)) return void res.status(403).json({ error: 'Only the installer\'s own window can do this.' });
  if (req.method === 'POST' && !req.is('application/json')) return void res.status(415).json({ error: 'JSON only' });
  next();
});
app.use(express.json());
app.use(express.static(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public'), { cacheControl: false }));

const isPhase = (id: string): id is PhaseId => (ORDER as string[]).includes(id);

app.get('/api/state', (_req, res) => res.json({ state: store.get(), live: store.live, meta: PHASE_META, stateDir: STATE_DIR }));

app.get('/api/log/:id', (req, res) => {
  if (!isPhase(req.params.id)) return void res.status(404).json({ error: 'unknown step' });
  res.json({ lines: store.recentLog(req.params.id) });
});

app.post('/api/target', (req, res) => {
  const text = String(req.body?.target ?? '').trim();
  const m = text.match(/^([A-Za-z0-9][A-Za-z0-9.-]*)(?::(\d{1,5}))?$/);
  if (text && !m) return void res.status(400).json({ error: 'Use an address like 192.168.1.50' });
  store.patchState({ device: { ...store.get().device, target: m ? `${m[1]}:${m[2] ?? 5555}` : '', adbConnected: false } });
  res.json({ ok: true });
});

app.post('/api/run/:id', (req, res) => {
  const { id } = req.params;
  if (!isPhase(id)) return void res.status(404).json({ error: 'unknown step' });
  if (store.get().activePhase) return void res.status(409).json({ error: 'Another step is already running.' });
  const payload = (req.body ?? {}) as RunPayload;
  const reason = refusal(store, id, payload);
  if (reason) return void res.status(400).json({ error: reason });
  res.json({ started: id });
  runPhase(store, id, payload).catch((e) => console.error(e));
});

app.post('/api/stop', (_req, res) => {
  stopCurrent();
  res.json({ ok: true });
});

const server = createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', verifyClient: ({ req }: { req: IncomingMessage }) => trusted(req) });
wss.on('error', () => {}); // the same error reaches server.on('error') below, which reports it
wss.on('connection', (ws) => ws.send(JSON.stringify({ type: 'state', state: store.get() })));
const broadcast = (msg: unknown) => {
  const s = JSON.stringify(msg);
  wss.clients.forEach((c) => c.readyState === 1 && c.send(s));
};
store.on('log', (e) => broadcast({ type: 'log', ...e }));
store.on('live', (live) => broadcast({ type: 'live', live }));
store.on('state', (state) => broadcast({ type: 'state', state }));

server.on('error', (e: NodeJS.ErrnoException) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${port} is in use. The installer may already be open at http://localhost:${port}` : e);
  process.exit(1);
});
const shutdown = () => {
  stopCurrent(); // do not leave a USB tool running with nobody watching it
  setTimeout(() => process.exit(0), 300);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
// The app holds our stdin open, so this fires even if the app crashes.
if (process.env.SWONAL_APP) process.stdin.on('end', shutdown).resume();
server.listen(port, HOST, () => {
  port = (server.address() as AddressInfo).port;
  console.log(`swonal-installer ${store.get().version} on http://localhost:${port}`);
  console.log(`progress and logs: ${STATE_DIR}`);
});
