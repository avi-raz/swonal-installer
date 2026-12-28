import express from 'express';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { runPhase } from './phases.js';
import { Store } from './state.js';
import type { PhaseId } from './state.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4777);
const store = new Store();
let running = false;

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

app.get('/api/state', (_req, res) => res.json(store.get()));

app.post('/api/target', (req, res) => {
  const target = String(req.body?.target ?? '').trim();
  store.patchState({ device: { ...store.get().device, target } });
  res.json(store.get());
});

app.post('/api/run/:id', async (req, res) => {
  const id = req.params.id as PhaseId;
  if (!store.get().phases[id]) return res.status(404).json({ error: 'unknown phase' });
  if (running) return res.status(409).json({ error: 'another phase is already running' });
  running = true;
  res.json({ started: id });
  try {
    await runPhase(store, id, req.body ?? {});
  } finally {
    running = false;
  }
});

const server = createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', (ws) => ws.send(JSON.stringify({ type: 'state', state: store.get() })));

const broadcast = (msg: unknown) => {
  const s = JSON.stringify(msg);
  wss.clients.forEach((c) => {
    if (c.readyState === 1) c.send(s);
  });
};
store.on('log', (e) => broadcast({ type: 'log', ...e }));
store.on('state', (state) => broadcast({ type: 'state', state }));

server.listen(PORT, () => {
  console.log(`swonal-installer on http://localhost:${PORT}`);
  console.log('state + logs under ~/.swonal-installer/  (STATUS.md is the Claude-readable summary)');
});
