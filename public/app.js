let state = null;
let meta = [];
let shown = null; // the step on screen
let picked = false; // true once the person clicks a step, so the page stops following along
const draft = {}; // ticks and typed text per step, kept across redraws
const $ = (id) => document.getElementById(id);

/** Build an element. Text is always set as text, never as HTML. */
function h(tag, props = {}, ...kids) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.filter((k) => k !== null && k !== undefined && k !== false));
  return e;
}
const icon = (name) => {
  const i = h('span', { className: `icon ${name}` });
  i.setAttribute('aria-hidden', 'true');
  return i;
};
const LABEL = { idle: 'Not started', running: 'Running', waiting: 'Needs you', passed: 'Done', failed: 'Failed', blocked: 'Stopped' };

async function post(url, body = {}) {
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return r.ok ? null : (await r.json()).error;
  } catch {
    return 'The installer is not answering. Quit the app and open it again.';
  }
}

const current = () => state.activePhase || (meta.find((m) => state.phases[m.id].status !== 'passed') || meta[meta.length - 1]).id;
const lockedBy = (id) => meta.slice(0, meta.findIndex((m) => m.id === id)).find((m) => state.phases[m.id].status !== 'passed');

function show(id) {
  if (shown === id) return;
  shown = id;
  loadLog();
}

function render() {
  if (!picked || state.activePhase) show(current());
  const focus = document.activeElement?.dataset?.key;
  const caret = document.activeElement?.selectionStart;
  renderSteps();
  $('step').replaceChildren(...stepView(meta.find((m) => m.id === shown)));
  const again = focus && document.querySelector(`[data-key="${focus}"]`);
  if (again) {
    again.focus({ preventScroll: true });
    if (typeof caret === 'number' && again.setSelectionRange) again.setSelectionRange(caret, caret);
  }
  $('about').textContent = `Version ${state.version}`;
  // Dock badge: 1 when a step is waiting for the person or has a problem.
  const needsYou = meta.some((m) => ['waiting', 'failed', 'blocked'].includes(state.phases[m.id].status));
  window.webkit?.messageHandlers?.attention?.postMessage(needsYou ? '1' : '');
}

function renderSteps() {
  $('steps').replaceChildren(
    ...meta.map((m) => {
      const { status } = state.phases[m.id];
      const b = h('button', { className: `nav ${status}`, onclick: () => { picked = m.id !== current(); show(m.id); render(); } }, icon(status === 'idle' && m.destructive ? 'danger' : status), m.nav, h('span', { className: 'sr' }, `, ${LABEL[status]}`));
      b.dataset.key = `nav-${m.id}`;
      if (m.id === shown) b.setAttribute('aria-current', 'step');
      return b;
    }),
  );
}

function stepView(m) {
  const p = state.phases[m.id];
  const d = (draft[m.id] ??= { ticks: m.safety.map(() => false), confirm: '', target: undefined, error: '' });
  const locked = lockedBy(m.id);
  const busy = !!state.activePhase;
  const running = p.status === 'running';
  const out = [
    h('p', { className: 'kicker' }, `Step ${meta.indexOf(m) + 1} of ${meta.length}`),
    h('h2', {}, m.title),
    h('p', { className: 'blurb' }, m.blurb),
  ];

  if (p.summary || running) {
    const kind = { passed: 'good', failed: 'bad', blocked: 'bad', waiting: 'warn' }[p.status] || 'info';
    const note = h('div', { className: `note ${kind}` }, icon(p.status), h('div', {}, h('strong', {}, LABEL[p.status]), h('p', {}, p.summary || 'Starting.')));
    note.setAttribute('role', 'status');
    out.push(note);
  }
  if (p.checks?.length) {
    out.push(h('ul', { className: 'checks' }, ...p.checks.map((c) => h('li', {}, icon({ pass: 'passed', warn: 'waiting', fail: 'failed' }[c.status]), h('div', {}, h('span', {}, c.label), h('span', { className: 'dim' }, c.detail), c.remedy && h('p', {}, c.remedy))))));
  }
  if (running) {
    out.push(h('div', { className: 'actions' }, stopButton(m)));
    return out;
  }
  if (locked) {
    out.push(h('p', { className: 'dim' }, `Finish "${locked.title}" first.`));
    return out;
  }
  // Once the Tonal has been written to, a new dump would not be stock.
  if (m.id === 'backup' && state.flashStartedAt) {
    out.push(h('p', { className: 'dim' }, `Your stock backup is in ${state.backup.dir}. The Tonal has been written to since, so it cannot be backed up again.`));
    return out;
  }

  if (m.safety.length) {
    const title = m.id === 'preflight' ? 'Before you start' : 'The motor powers up in this step';
    out.push(
      h('fieldset', { className: m.id === 'preflight' ? 'plain' : '' }, h('legend', {}, title),
        ...m.safety.map((text, i) => {
          const box = h('input', { type: 'checkbox', checked: d.ticks[i], onchange: (e) => { d.ticks[i] = e.target.checked; d.error = ''; render(); } });
          box.dataset.key = `tick-${m.id}-${i}`;
          return h('label', {}, box, h('span', {}, text));
        })),
    );
  }
  if (m.id === 'install' || m.id === 'verify') {
    const input = h('input', { type: 'text', value: d.target ?? state.device.target, placeholder: '192.168.1.50', autocomplete: 'off', spellcheck: false, oninput: (e) => { d.target = e.target.value; } });
    input.dataset.key = 'target';
    out.push(h('label', { className: 'field' }, 'Address of the Tonal', input));
  }
  if (m.id === 'flash') {
    const input = h('input', { type: 'text', value: d.confirm, autocomplete: 'off', spellcheck: false, oninput: (e) => { d.confirm = e.target.value; } });
    input.dataset.key = 'confirm';
    out.push(h('label', { className: 'field' }, 'Type FLASH to confirm', input));
  }

  const go = h('button', { className: m.destructive ? 'primary danger' : 'primary', disabled: busy, onclick: () => start(m, d) }, p.status === 'idle' ? m.action : p.status === 'waiting' ? 'Continue' : 'Run again');
  go.dataset.key = `go-${m.id}`;
  const recheck = m.id === 'backup' && p.status !== 'passed' && state.backup.lastDir && h('button', { disabled: busy, onclick: () => start(m, d, { recheck: true }) }, 'Check the last copy again');
  const err = h('p', { className: 'error' }, d.error);
  err.setAttribute('role', 'alert');
  out.push(h('div', { className: 'actions' }, go, recheck), err);
  return out;
}

function stopButton(m) {
  return h('button', {
    onclick: () => {
      if (m.id === 'flash' && !confirm('If writing has started, stopping leaves the boot image incomplete and you must flash again before using the Tonal. Stop?')) return;
      post('/api/stop');
    },
  }, 'Stop');
}

async function start(m, d, extra = {}) {
  d.error = '';
  if ((m.id === 'install' || m.id === 'verify') && d.target !== undefined) {
    d.error = (await post('/api/target', { target: d.target })) || '';
    if (!d.error) d.target = undefined;
  }
  if (!d.error) d.error = (await post(`/api/run/${m.id}`, { safety: d.ticks.every(Boolean), confirm: d.confirm, ...extra })) || '';
  if (!d.error) {
    picked = false;
    delete draft[m.id]; // every new run needs fresh ticks
  }
  render();
}

// --- log ---
const logBox = $('log');
let live = null; // the progress line that gets replaced
function addLine(line, progress) {
  const atEnd = logBox.scrollHeight - logBox.scrollTop - logBox.clientHeight < 40;
  if (!live) {
    live = h('div');
    logBox.append(live);
  }
  live.textContent = line;
  live.className = line.startsWith('$ ') ? 'cmd' : /^!|error|failed/i.test(line) ? 'err' : /^(#|===)/.test(line) ? 'dim' : '';
  if (!progress) live = null;
  while (logBox.childElementCount > 3000) logBox.firstChild.remove();
  if (atEnd) logBox.scrollTop = logBox.scrollHeight;
}
async function loadLog() {
  const id = shown;
  const { lines } = await (await fetch(`/api/log/${id}`)).json();
  if (id !== shown) return;
  logBox.replaceChildren();
  live = null;
  lines.forEach((l) => addLine(l));
  logBox.scrollTop = logBox.scrollHeight;
}

// --- live updates ---
function connect() {
  const ws = new WebSocket(`ws://${location.host}/ws`);
  ws.onopen = async () => {
    const s = await (await fetch('/api/state')).json();
    ({ state, meta } = s);
    $('offline').hidden = true;
    shown = null;
    render();
  };
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'state') {
      state = msg.state;
      if (meta.length) render();
    } else if (msg.phase === shown) {
      if (msg.line === `=== ${shown} started ===`) logBox.replaceChildren(), (live = null);
      addLine(msg.line, msg.progress);
    }
  };
  ws.onclose = () => {
    $('offline').hidden = false;
    setTimeout(connect, 1500);
  };
}
connect();
