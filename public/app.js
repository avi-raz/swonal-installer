let state = null;
let meta = [];
let live = null; // what the running step is doing right now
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
      const b = h('button', { className: `nav ${status}`, onclick: () => { picked = m.id !== current(); show(m.id); render(); } }, icon(status), m.nav, h('span', { className: 'sr' }, `, ${LABEL[status]}`));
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
  ];
  if (running) {
    out.push(h('div', { id: 'live' }), h('div', { className: 'actions' }, stopButton(m)));
    if (p.checks?.length) out.push(checkList(p));
    queueMicrotask(renderLive);
    return out;
  }
  out.push(h('p', { className: 'blurb' }, m.blurb), h('p', { className: 'time' }, p.status === 'passed' && took(p) ? `Took ${took(p)}.` : `Time: ${m.time}.`));

  if (p.summary) {
    const kind = { passed: 'good', failed: 'bad', blocked: 'bad', waiting: 'warn' }[p.status] || 'info';
    const note = h('div', { className: `note ${kind}` }, icon(p.status), h('div', {}, h('strong', {}, LABEL[p.status]), h('p', {}, p.summary), p.fix?.length && h('ol', {}, ...p.fix.map((t) => h('li', {}, t)))));
    note.setAttribute('role', 'status');
    out.push(note);
  }
  if (p.checks?.length) {
    out.push(checkList(p));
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

  const partial = m.id === 'backup' && p.status !== 'passed' && state.backup.partial;
  const pct = partial && Math.floor((100 * partial.done) / partial.total);
  if (partial) {
    out.push(h('div', { className: 'note info' }, icon('waiting'), h('div', {}, h('strong', {}, `${pct}% is already copied`),
      h('p', {}, `${size(partial.done)} of ${size(partial.total)} is on this Mac, and the backup can continue from there. Keep the Tonal switched off until the app asks for it. If it starts up normally, its data changes and the backup has to start over.`))));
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

  const go = h('button', { className: m.destructive ? 'primary danger' : 'primary', disabled: busy, onclick: () => start(m, d, partial ? { resume: true } : {}) }, partial ? 'Continue backup' : p.status === 'idle' ? m.action : p.status === 'waiting' ? 'Continue' : 'Run again');
  go.dataset.key = `go-${m.id}`;
  const fresh = partial && h('button', { disabled: busy, onclick: () => confirm('Copy everything again from the beginning? The part already copied will not be used.') && start(m, d) }, 'Start over');
  const recheck = m.id === 'backup' && p.status !== 'passed' && state.backup.lastDir && (state.backup.verified || !partial) && h('button', { disabled: busy, onclick: () => start(m, d, { recheck: true }) }, state.backup.verified ? 'Use the earlier good copy' : 'Check the last copy again');
  const err = h('p', { className: 'error' }, d.error);
  err.setAttribute('role', 'alert');
  out.push(h('div', { className: 'actions' }, go, fresh, recheck), err);
  return out;
}

function checkList(p) {
  return h('ul', { className: 'checks' }, ...p.checks.map((c) => h('li', {}, icon({ pass: 'passed', warn: 'waiting', fail: 'failed' }[c.status]), h('div', {}, h('span', {}, c.label), h('span', { className: 'dim' }, c.detail), c.remedy && h('p', {}, c.remedy)))));
}

// --- what is happening now ---
const clock = (s) => {
  s = Math.max(0, Math.round(s));
  const two = (n) => String(n).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
};
/** Rounded, because an estimate to the second would be a lie. */
function about(s) {
  if (s < 60) return 'Less than a minute left';
  let min = Math.round(s / 60);
  if (min > 20) min = Math.round(min / 5) * 5;
  if (min < 60) return `About ${min} min left`;
  return `About ${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''} left`;
}
const size = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.round(n / 1e6)} MB`);
const took = (p) => {
  const s = (Date.parse(p.endedAt) - Date.parse(p.startedAt)) / 1000;
  return !(s > 0) ? '' : s < 60 ? `${Math.round(s)} seconds` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`;
};

let spoken = '';
function renderLive() {
  const box = $('live');
  if (!box) return;
  const l = live || { title: 'Starting', detail: '', since: Date.now(), stages: [] };
  const p = state.phases[shown];
  const stageFor = (Date.now() - l.since) / 1000;
  const total = (Date.now() - Date.parse(p.startedAt)) / 1000;
  const stuck = l.help && stageFor > l.help.after;
  const kids = [h('div', { className: 'livehead' }, h('strong', {}, l.title), l.eta !== undefined && h('span', {}, about(l.eta)))];
  if (l.total) {
    const pct = Math.min(100, (100 * l.done) / l.total);
    const bar = h('div', { className: 'bar' }, h('i', {}));
    bar.firstChild.style.width = `${pct}%`;
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-label', l.title);
    bar.setAttribute('aria-valuenow', Math.floor(pct));
    const amount = l.unit === 'bytes' ? `, ${size(l.done)} of ${size(l.total)}` : l.unit === 'items' ? `, ${l.done} of ${l.total}` : '';
    kids.push(bar, h('p', { className: 'nums' }, h('span', {}, `${l.counting ? `${l.counting} ` : ''}${Math.floor(pct)}%${amount}`), h('span', {}, `${l.rate ? `${(l.rate / 1e6).toFixed(l.rate < 1e7 ? 1 : 0)} MB/s, ` : ''}running for ${clock(total)}`)));
  }
  if (l.detail) kids.push(h('p', { className: 'dim' }, l.detail));
  if (!l.total) kids.push(h('p', { className: 'nums' }, h('span', {}, l.help ? `Waiting for ${clock(stageFor)}` : `Running for ${clock(total)}`)));
  if (l.warning) kids.push(h('p', { className: 'callout warn' }, l.warning));
  if (stuck) kids.push(h('div', { className: 'callout warn' }, l.help.intro, h('ol', {}, ...l.help.steps.map((t) => h('li', {}, t)))));
  if (l.stages.length) {
    kids.push(h('ol', { className: 'stages' }, ...l.stages.map((s) => {
      const li = h('li', { className: s.state }, icon({ done: 'passed', active: 'running', do: 'waiting', todo: 'idle' }[s.state]), s.label);
      if (s.state === 'active') li.setAttribute('aria-current', 'step');
      return li;
    })));
  }
  if (l.reminder) kids.push(h('p', { className: 'callout' }, l.reminder));
  box.replaceChildren(...kids.filter(Boolean));
  // Read out a new stage or problem once, not the numbers every second.
  const say = `${l.title}. ${l.warning || (stuck ? l.help.intro : '')}`;
  if (say !== spoken) $('say').textContent = spoken = say;
}
setInterval(() => state?.activePhase && shown === state.activePhase && renderLive(), 1000);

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
let open = null; // the progress line that gets replaced
let last = null; // the last finished line, to count repeats
function addLine(line, progress) {
  const atEnd = logBox.scrollHeight - logBox.scrollTop - logBox.clientHeight < 40;
  if (!progress && last?.text === line) {
    last.n++;
    last.el.textContent = `${line}  (${last.n} times)`;
    $('lastline').textContent = last.el.textContent;
    return;
  }
  const el = open || logBox.appendChild(h('div'));
  el.textContent = line;
  el.className = line.startsWith('$ ') ? 'cmd' : /^!|error|failed/i.test(line) ? 'err' : /^(#|===)/.test(line) ? 'dim' : '';
  open = progress ? el : null;
  if (!progress) {
    last = { text: line, n: 1, el };
    $('lastline').textContent = line;
  }
  while (logBox.childElementCount > 3000) logBox.firstChild.remove();
  if (atEnd) logBox.scrollTop = logBox.scrollHeight; // never pull someone back who has scrolled up
}
function clearLog() {
  logBox.replaceChildren();
  open = last = null;
  $('lastline').textContent = '';
}
async function loadLog() {
  const id = shown;
  const { lines } = await (await fetch(`/api/log/${id}`)).json();
  if (id !== shown) return;
  clearLog();
  lines.forEach((l) => addLine(l));
  logBox.scrollTop = logBox.scrollHeight;
}
$('logbox').addEventListener('toggle', () => { logBox.scrollTop = logBox.scrollHeight; });

// --- live updates ---
function connect() {
  const ws = new WebSocket(`ws://${location.host}/ws`);
  ws.onopen = async () => {
    const s = await (await fetch('/api/state')).json();
    ({ state, meta, live } = s);
    $('offline').hidden = true;
    const was = picked && shown;
    shown = null; // load the log again
    if (was) show(was);
    render();
  };
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'state') {
      state = msg.state;
      if (meta.length) render();
    } else if (msg.type === 'live') {
      live = msg.live;
      if (state?.activePhase === shown) renderLive();
    } else if (msg.phase === shown) {
      if (msg.line === `=== ${shown} started ===`) clearLog();
      addLine(msg.line, msg.progress);
    }
  };
  ws.onclose = () => {
    $('offline').hidden = false;
    setTimeout(connect, 1500);
  };
}
connect();
