const ORDER = ['preflight', 'backup', 'patch', 'flash', 'install', 'verify'];
let state = null;
let running = false;

const el = (id) => document.getElementById(id);
const logBox = el('log');
const logFilter = el('logfilter');

function wsConnect() {
  const ws = new WebSocket(`ws://${location.host}/ws`);
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'state') {
      state = msg.state;
      render();
    } else if (msg.type === 'log') {
      appendLog(msg.phase, msg.line);
    }
  };
  ws.onclose = () => setTimeout(wsConnect, 1200);
}

function appendLog(phase, line) {
  const want = logFilter.value;
  if (want !== 'all' && want !== phase) return;
  const div = document.createElement('div');
  if (line.startsWith('$ ')) div.className = 'cmd';
  else if (line.startsWith('# exit')) div.className = 'exit';
  else if (line.startsWith('!')) div.className = 'err';
  div.textContent = `[${phase}] ${line}`;
  logBox.appendChild(div);
  logBox.scrollTop = logBox.scrollHeight;
}

// A phase is gated until the previous one has passed (preflight has no gate).
function gateMet(id) {
  const i = ORDER.indexOf(id);
  if (i <= 0) return true;
  return state.phases[ORDER[i - 1]].status === 'passed';
}

function render() {
  if (!state) return;
  el('machine').textContent = `${state.machine} (${state.os})`;
  const t = el('target');
  if (document.activeElement !== t) t.value = state.device.target || '';
  const conn = el('conn');
  conn.textContent = state.device.adbConnected ? `connected ${state.device.target}` : 'not connected';
  conn.classList.toggle('ok', state.device.adbConnected);
  running = !!state.activePhase;

  const wrap = el('phases');
  wrap.innerHTML = '';
  ORDER.forEach((id, i) => wrap.appendChild(card(state.phases[id], i)));
}

function card(p, i) {
  const c = document.createElement('div');
  c.className = `card ${p.status}${p.destructive ? ' destructive' : ''}`;

  const top = document.createElement('div');
  top.className = 'card-top';
  top.innerHTML = `<span class="idx">${i + 1}</span><h3>${p.title}</h3><span class="pill ${p.status}">${p.status}</span>`;
  c.appendChild(top);

  const blurb = document.createElement('p');
  blurb.className = 'blurb';
  blurb.textContent = p.blurb;
  c.appendChild(blurb);

  if (p.checks && p.checks.length) {
    const ul = document.createElement('ul');
    ul.className = 'checks';
    for (const ck of p.checks) {
      const li = document.createElement('li');
      const glyph = ck.status === 'pass' ? 'OK ' : ck.status === 'warn' ? '! ' : 'X ';
      li.innerHTML = `<span class="ck ${ck.status}">${glyph}</span><span><span class="lbl">${ck.label}</span> <span class="det">${ck.detail}</span>${ck.remedy ? `<span class="rem">${ck.remedy}</span>` : ''}</span>`;
      ul.appendChild(li);
    }
    c.appendChild(ul);
  }

  if (p.summary) {
    const s = document.createElement('p');
    s.className = `summary ${p.status === 'passed' ? 'good' : p.status === 'failed' || p.status === 'blocked' ? 'bad' : ''}`;
    s.textContent = p.summary;
    c.appendChild(s);
  }

  const actions = document.createElement('div');
  actions.className = 'actions';
  const gated = !gateMet(p.id);

  if (p.id === 'flash') {
    const box = document.createElement('div');
    box.className = 'confirm';
    const inp = document.createElement('input');
    inp.placeholder = 'type FLASH';
    inp.id = 'flashconfirm';
    const btn = mkRun(p, 'danger', () => ({ confirm: (el('flashconfirm') || {}).value || '' }));
    box.appendChild(inp);
    box.appendChild(btn);
    actions.appendChild(box);
  } else {
    actions.appendChild(mkRun(p, p.destructive ? 'danger' : ''));
  }

  if (gated) {
    const g = document.createElement('span');
    g.className = 'blurb';
    g.textContent = `waiting for "${state.phases[ORDER[ORDER.indexOf(p.id) - 1]].title}" to pass`;
    actions.appendChild(g);
  }
  c.appendChild(actions);
  return c;
}

function mkRun(p, cls, payloadFn) {
  const btn = document.createElement('button');
  if (cls) btn.className = cls;
  btn.textContent = p.status === 'running' ? 'running...' : p.status === 'passed' ? 're-run' : 'run';
  btn.disabled = running || !gateMet(p.id);
  btn.onclick = async () => {
    const body = payloadFn ? payloadFn() : {};
    const r = await fetch(`/api/run/${p.id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) appendLog(p.id, `! ${(await r.json()).error}`);
  };
  return btn;
}

el('target').addEventListener('change', async (e) => {
  await fetch('/api/target', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ target: e.target.value.trim() }) });
});
el('clearlog').onclick = () => (logBox.innerHTML = '');
logFilter.innerHTML = '<option value="all">all phases</option>' + ORDER.map((p) => `<option value="${p}">${p}</option>`).join('');

fetch('/api/state').then((r) => r.json()).then((s) => { state = s; render(); });
wsConnect();
