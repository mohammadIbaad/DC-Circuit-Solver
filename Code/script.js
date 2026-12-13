'use strict';
const $ = s => document.querySelector(s), G = 20, KEY = 'voltslab.v1';
// type: [name prefix, default value, unit, label]
const PARTS = { V:['V',12,'V','Battery'], AC:['AC',10,'V','AC source'], R:['R',1000,'Ω','Resistor'], C:['C',1e-4,'F','Capacitor'], L:['L',10,'H','Inductor'],
  S:['S',0,'','Switch'], SW2:['SW',0,'','2-way switch'], I:['I',0.01,'A','Current source'], D:['D',0,'','Diode'], LAMP:['LP',100,'Ω','Lamp'],
  VM:['VM',0,'','Voltmeter'], AM:['AM',0,'','Ammeter'], GND:['GND',0,'','Ground'] };
const POSITIVE = ['R', 'C', 'L', 'LAMP'], isSwitch = t => t === 'S' || t === 'SW2';
// time step in seconds, simulated time, stored capacitor voltages and inductor currents, dot positions
const H = 0.002;
let clock = 0, state = {}, phase = {};
const uid = () => Math.random().toString(36).slice(2, 9);
const key = p => p[0] + ',' + p[1];
const same = (a, b) => a[0] === b[0] && a[1] === b[1];

let store;
try { store = JSON.parse(localStorage.getItem(KEY)); } catch {}
store = store || { projects: {}, current: null, side: true };
store.settings = { real: true, grid: true, dots: true, auto: true, dark: false, ...store.settings };

let doc = { parts: [], wires: [] }, past = [], future = [], last = '', dirty = false;
let sel = null, tool = 'select', draft = null, drag = null, running = false, click = {};
const view = { x: 0, y: 0, k: 1 };

/* ---------- geometry ---------- */
function pins(c) {
  const base = c.type === 'GND' ? [[0, -20]] : c.type === 'SW2' ? [[-40, 0], [40, -20], [40, 20]] : [[-40, 0], [40, 0]];
  return base.map(([x, y]) => {
    for (let i = 0; i < c.rot; i++) [x, y] = [-y, x];
    return [c.x + x, c.y + y];
  });
}
// A wire runs from a to b: horizontal first, then vertical.
const corner = w => [w.b[0], w.a[1]];
const between = (v, a, b) => v >= Math.min(a, b) && v <= Math.max(a, b);
const onLeg = (p, a, b) => (a[0] === b[0] && p[0] === a[0] && between(p[1], a[1], b[1])) ||
  (a[1] === b[1] && p[1] === a[1] && between(p[0], a[0], b[0]));
const onWire = (p, w) => !same(p, w.a) && !same(p, w.b) && (onLeg(p, w.a, corner(w)) || onLeg(p, corner(w), w.b));
const path = w => `M${w.a}L${corner(w)}L${w.b}`;
const allPins = () => doc.parts.flatMap(pins);
const ends = () => [...allPins(), ...doc.wires.flatMap(w => [w.a, w.b])];

// Split wires wherever a pin or wire end touches them, so junctions are shared end points.
function normalize() {
  for (const p of ends()) for (const w of [...doc.wires]) if (onWire(p, w))
    doc.wires.splice(doc.wires.indexOf(w), 1, { id: uid(), a: w.a, b: p, s: 1 }, { id: uid(), a: p, b: w.b, s: 1 });
  const seen = new Set();
  const across = new Set(doc.parts.filter(c => c.type !== 'GND').map(c => pins(c).map(key).sort().join('|')));
  doc.wires = doc.wires.filter(w => {
    const k = [key(w.a), key(w.b)].sort().join('|');
    // a part dropped onto a wire goes in series with it
    if (same(w.a, w.b) || seen.has(k) || (w.s && across.has(k))) return false;
    delete w.s;
    return seen.add(k);
  });
}

/* ---------- solver: nodal analysis, repeated (Newton-Raphson) for diodes and transistors ---------- */
function gauss(M) {
  const n = M.length;
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(M[r][i]) > Math.abs(M[p][i])) p = r;
    if (Math.abs(M[p][i]) < 1e-15) throw 'No unique solution. Check the sources and wiring.';
    [M[i], M[p]] = [M[p], M[i]];
    for (let r = 0; r < n; r++) {
      const f = r === i ? 0 : M[r][i] / M[i][i];
      if (f) for (let q = i; q <= n; q++) M[r][q] -= f * M[i][q];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}
function solve(h = H) {
  const par = {};
  const find = k => { par[k] ??= k; return par[k] === k ? k : (par[k] = find(par[k])); };
  const join = (a, b) => { par[find(a)] = find(b); };
  if (!doc.parts.length) throw 'The sheet is empty. Place some parts first.';
  doc.wires.forEach(w => join(key(w.a), key(w.b)));
  const gnds = doc.parts.filter(c => c.type === 'GND').map(c => key(pins(c)[0]));
  if (!gnds.length) throw 'Missing ground: place a ground and wire it to the circuit.';
  gnds.forEach(g => join(g, gnds[0]));
  const touch = {};
  ends().forEach(p => touch[key(p)] = (touch[key(p)] || 0) + 1);
  for (const c of doc.parts) if (c.type !== 'SW2' && pins(c).some(p => touch[key(p)] < 2)) throw `Floating node: ${c.name} has an unconnected pin.`;
  const ground = find(gnds[0]);
  const els = doc.parts.filter(c => c.type !== 'GND').map(c => ({ c, n: pins(c).map(p => find(key(p))), out: pins(c).map(() => 0), s: [0, 0] }));
  // every part must have some path to ground
  const links = ({ c, n }) => c.type === 'I' ? [] : n.slice(1).map(k => [n[0], k]);
  const seen = new Set([ground]);
  for (let size = 0; size !== seen.size;) {
    size = seen.size;
    els.flatMap(links).forEach(([a, b]) => { if (seen.has(a)) seen.add(b); if (seen.has(b)) seen.add(a); });
  }
  for (const { c, n } of els) if (n.some(k => !seen.has(k))) throw `Floating node: ${c.name} has no path to ground.`;
  // voltage sources, closed switches and ammeters carry their own unknown current
  const up = {}, root = k => (up[k] ? root(up[k]) : k), branches = [];
  for (const source of [false, true]) for (const e of els) {
    const t = e.c.type;
    if (source ? t !== 'V' && t !== 'AC' : !(t === 'AM' || t === 'SW2' || (t === 'S' && e.c.closed))) continue;
    const q = t === 'SW2' && !e.c.closed ? 2 : 1, x = root(e.n[0]), y = root(e.n[q]);
    if (x !== y) { up[x] = y; branches.push({ e, q }); }
    else if (source) throw `Shorted source: ${e.c.name} is short-circuited or in parallel with another source.`;
  }
  const nodes = [...new Set(els.flatMap(e => e.n))].filter(k => k !== ground), N = nodes.length, size = N + branches.length;
  const id = k => nodes.indexOf(k), Vt = 0.02585;
  let x = Array(size).fill(0), limited, done = false;
  // keeps exponential junction voltages from jumping too far in one step
  const limit = (v, old, n, Is) => {
    if (v <= n * Math.log(n / (1.414 * Is)) || Math.abs(v - old) <= 2 * n) return v;
    limited = true;
    return old > 0 ? old + n * Math.log(Math.max(1e-9, 1 + (v - old) / n)) : n * Math.log(v / n);
  };
  for (let it = 0; it < 300 && !done; it++) {
    limited = false;
    const M = Array.from({ length: size }, () => Array(size + 1).fill(0));
    const G = (i, j, g) => { if (i >= 0 && j >= 0) M[i][j] += g; };
    const J = (i, amps) => { if (i >= 0) M[i][size] += amps; };
    const cond = (a, b, g) => { G(a, a, g); G(b, b, g); G(a, b, -g); G(b, a, -g); };
    for (let i = 0; i < N; i++) M[i][i] += 1e-12;
    for (const e of els) {
      const { c, n } = e, t = c.type, [a, b, d] = n.map(id), V = n.map(k => x[id(k)] || 0);
      if (t === 'R' || t === 'LAMP') cond(a, b, 1 / c.value);
      else if (t === 'VM') cond(a, b, 1e-7);
      else if (t === 'I') { J(a, c.value); J(b, -c.value); }
      else if (t === 'C') {
        // backward Euler: a capacitor is a conductance C/h beside a current source
        const g = c.value / h, i = g * (state[c.id] || 0);
        cond(a, b, g); J(a, i); J(b, -i);
      } else if (t === 'L') {
        // an inductor is a conductance h/L beside its last current
        const i = state[c.id] || 0;
        cond(a, b, h / c.value + 1e-5); J(a, -i); J(b, i);
      } else if (t === 'D') {
        const v = e.s[0] = limit(V[0] - V[1], e.s[0], Vt, 1e-14);
        const i = 1e-14 * (Math.exp(v / Vt) - 1), g = 1e-14 / Vt * Math.exp(v / Vt);
        cond(a, b, g); J(a, -(i - g * v)); J(b, i - g * v);
      }
    }
    branches.forEach(({ e, q }, m) => {
      const k = N + m, i = id(e.n[0]), j = id(e.n[q]);
      G(i, k, 1); G(k, i, 1); G(j, k, -1); G(k, j, -1);
      M[k][size] = e.c.type === 'V' ? e.c.value : e.c.type === 'AC' ? e.c.value * Math.sin(2 * Math.PI * e.c.freq * (clock + h)) : 0;
    });
    const next = gauss(M);
    done = it > 0 && !limited && next.every((v, i) => Math.abs(v - x[i]) < 1e-6 * (1 + Math.abs(v)));
    x = next;
  }
  if (!done) throw 'The solver did not converge. Add a series resistor to diodes.';
  const V = { [ground]: 0 }, names = { [ground]: '0 V ref' };
  nodes.forEach((k, i) => { V[k] = x[i]; names[k] = 'N' + (i + 1); });
  if (els.some(e => e.c.type === 'I') && nodes.some(k => Math.abs(V[k]) > 1e6)) throw 'A current source has no closed path.';
  // current each part pushes into the wires, pin by pin
  const flowThrough = (e, q, i) => { e.out[0] -= i; e.out[q] += i; };
  for (const e of els) {
    const { c, n } = e, t = c.type, v = V[n[0]] - V[n[1]];
    if (t === 'R' || t === 'LAMP') flowThrough(e, 1, v / c.value);
    if (t === 'VM') flowThrough(e, 1, v * 1e-7);
    if (t === 'I') flowThrough(e, 1, -c.value);
    if (t === 'C') flowThrough(e, 1, c.value / h * (v - (state[c.id] || 0)));
    if (t === 'L') flowThrough(e, 1, (state[c.id] || 0) + (h / c.value + 1e-5) * v);
    if (t === 'D') flowThrough(e, 1, 1e-14 * (Math.exp(v / Vt) - 1));
  }
  branches.forEach(({ e, q }, m) => flowThrough(e, q, x[N + m]));
  const inj = {}, adj = {}, flow = {}, visited = new Set();
  const rows = els.map(({ c, n, out }) => {
    pins(c).forEach((p, m) => inj[key(p)] = (inj[key(p)] || 0) + out[m]);
    const i = -out[0];
    const zero = a => Math.abs(a) < 1e-9 ? 0 : a;
    return { c, v: V[n[0]] - V[n[1]], i: zero(i), p: zero(-n.reduce((s, k, m) => s + V[k] * out[m], 0)) };
  });
  if (rows.some(r => r.c.type === 'D' && Math.abs(r.i) > 100)) throw 'Diode current is far too large. Add a series resistor.';
  doc.wires.forEach(w => {
    (adj[key(w.a)] ??= []).push([key(w.b), w]);
    (adj[key(w.b)] ??= []).push([key(w.a), w]);
  });
  const walk = k => {
    visited.add(k);
    let sum = inj[k] || 0;
    for (const [next, w] of adj[k] || []) if (!visited.has(next)) {
      const s = walk(next);
      flow[w.id] = key(w.a) === next ? s : -s;
      sum += s;
    }
    return sum;
  };
  [...gnds, ...Object.keys(adj)].forEach(k => visited.has(k) || walk(k));
  return { V, names, rows, flow, find };
}

/* ---------- values ---------- */
function fmt(v, u) {
  if (v === undefined) return '—';
  if (Math.abs(v) < 1e-12) return '0 ' + u;
  const e = Math.max(-4, Math.min(3, Math.floor(Math.log10(Math.abs(v)) / 3)));
  return +(v / 1000 ** e).toPrecision(4) + ' ' + ['p', 'n', 'µ', 'm', '', 'k', 'M', 'G'][e + 4] + u;
}
function parseValue(s) {
  const m = s.trim().match(/^(-?(?:\d+\.?\d*|\.\d+))\s*(meg|[pnuµmkKMG])?\s*(?:Ω|ohms?|Hz|V|A|F|H)?$/);
  const mult = { p: 1e-12, n: 1e-9, u: 1e-6, µ: 1e-6, m: 1e-3, k: 1e3, K: 1e3, M: 1e6, meg: 1e6, G: 1e9 };
  return m ? m[1] * (mult[m[2]] || 1) : NaN;
}

/* ---------- drawing ---------- */
const line = (x1, y1, x2, y2, extra = '') => `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" ${extra}/>`;
const leads = e => line(-40, 0, -e, 0) + line(e, 0, 40, 0);
function bands(v) {
  const C = ['#000', '#7b3f00', '#d00', '#f80', '#fd0', '#0a0', '#06c', '#808', '#888', '#fff'];
  let e = Math.floor(Math.log10(v)) - 1, d = Math.round(v / 10 ** e);
  if (d >= 100) { d /= 10; e++; }
  return [C[Math.floor(d / 10)], C[d % 10], e === -1 ? '#c9a227' : e === -2 ? '#bbb' : C[e] || '#000', '#c9a227']
    .map((col, i) => `<rect x="${[-17, -9, -1, 13][i]}" y="-10" width="5" height="20" fill="${col}" stroke="none"/>`).join('');
}
function symbol(c, r) {
  const t = c.type, on = r && Math.abs(r.i) > 5e-4;
  const ring = (n, letter) => leads(n) + `<circle class="box" r="${n}"/>` + (letter ? `<text y="5">${letter}</text>` : '');
  const diode = fill => leads(12) + `<path class="box" d="M-12-12V12L12 0Z" ${fill}/>`;
  if (t === 'D') return diode('') + line(12, -12, 12, 12);
  if (t === 'LAMP') return (on ? `<circle class="glow warm" r="34" style="opacity:${Math.min(1, .25 + Math.abs(r.p))}"/>` : '') + ring(16) + '<path d="M-11-11L11 11M11-11L-11 11"/>';
  if (t === 'C') return leads(6) + '<path d="M-6-15V15M6-15V15" stroke-width="4"/>';
  if (t === 'L') return leads(24) + '<path d="M-24 0a6 6 0 0 1 12 0a6 6 0 0 1 12 0a6 6 0 0 1 12 0a6 6 0 0 1 12 0"/>';
  if (t === 'AC') return ring(18) + '<path d="M-11 0q5.5-14 11 0t11 0"/>';
  if (t === 'VM') return ring(16, 'V');
  if (t === 'AM') return ring(16, 'A');
  if (t === 'SW2') return line(-40, 0, -18, 0) + line(18, -20, 40, -20) + line(18, 20, 40, 20) + line(-18, 0, 18, c.closed ? -20 : 20, 'stroke-width="4"') + '<circle cx="-18" r="3"/><circle cx="18" cy="-20" r="3"/><circle cx="18" cy="20" r="3"/>';
  const real = store.settings.real;
  if (c.type === 'R') return leads(24) + (real
    ? `<rect x="-24" y="-11" width="48" height="22" rx="8" style="fill:#d9b779"/>${bands(c.value)}`
    : '<rect class="box" x="-24" y="-9" width="48" height="18"/>');
  if (c.type === 'V') return real
    ? leads(24) + '<rect x="-24" y="-15" width="48" height="30" rx="4" style="fill:#333"/><rect x="-24" y="-15" width="18" height="30" rx="4" style="fill:#c8702a"/><path d="M-20 0h10m-5-5v10M9 0h10" style="stroke:#fff"/>'
    : leads(6) + line(-6, -16, -6, 16) + line(6, -8, 6, 8, 'stroke-width="6"') + '<path d="M-20-10h8m-4-4v8"/>';
  if (c.type === 'I') return leads(18) + '<circle class="box" r="18"/><path d="M10 0H-10m6-5-6 5 6 5"/>';
  if (c.type === 'S') return leads(18) + (real ? '<rect class="box" x="-24" y="-5" width="48" height="14" rx="3"/>' : '') +
    line(-18, 0, c.closed ? 18 : 12, c.closed ? 0 : -20, 'stroke-width="4"') + '<circle cx="-18" r="3"/><circle cx="18" r="3"/>';
  return line(0, -20, 0, 0) + '<path class="box" d="M-12 0H12L0 14Z"/>';
}

function render() {
  let result = null, error = '';
  if (running) try { result = solve(); } catch (e) { error = String(e); }
  let s = '';
  for (const w of doc.wires) {
    s += `<g data-wire="${w.id}"><path class="hit" d="${path(w)}"/><path class="wire ${sel === w.id ? 'sel' : ''}" d="${path(w)}"/></g>`;
    const i = result?.flow[w.id];
    if (store.settings.dots && Math.abs(i) > 1e-9) {
      s += `<path class="flow" data-flow="${w.id}" d="${path(w)}" style="stroke-dashoffset:${-(phase[w.id] || 0)}"/>`;
    }
  }
  const count = {};
  ends().forEach(p => count[key(p)] = (count[key(p)] || 0) + 1);
  for (const k in count) if (count[k] > 2) s += `<circle class="junction" cx="${k.split(',')[0]}" cy="${k.split(',')[1]}" r="4.5"/>`;
  for (const c of doc.parts) {
    const three = pins(c).length === 3, tall = !three && c.rot % 2, x = c.x + (three ? -34 : tall ? 42 : 0), r = result?.rows.find(q => q.c === c);
    s += `<g data-id="${c.id}"><g class="part ${sel === c.id ? 'sel' : ''}" transform="translate(${c.x} ${c.y}) rotate(${c.rot * 90})"><rect x="-28" y="-22" width="56" height="44" fill="transparent" stroke="none"/>${symbol(c, r)}</g>`;
    if (c.type !== 'GND') {
      s += `<text x="${x}" y="${c.y - (tall ? 8 : 22)}">${c.name} ${c.type === 'S' ? (c.closed ? 'closed' : 'open') : c.type === 'SW2' ? (c.closed ? 'A' : 'B') : PARTS[c.type][2] ? fmt(c.value, PARTS[c.type][2]) + (c.type === 'AC' ? ', ' + c.freq + ' Hz' : '') : ''}</text>`;
      if (r) s += `<text class="live" x="${x}" y="${c.y + (tall ? 8 : 30)}">${fmt(Math.abs(r.i), 'A')}</text>`;
    }
    s += pins(c).map(p => `<circle class="pin" cx="${p[0]}" cy="${p[1]}" r="3"/>`).join('') + '</g>';
  }
  if (result) {
    const shown = new Set();
    for (const p of ends()) {
      const n = result.find(key(p));
      if (result.names[n] && !shown.has(n)) {
        shown.add(n);
        s += `<text class="live" x="${p[0]}" y="${p[1] - 8}">${result.names[n]}${result.V[n] === 0 && result.names[n] === '0 V ref' ? '' : ' = ' + fmt(result.V[n], 'V')}</text>`;
      }
    }
  }
  $('#scene').innerHTML = s;
  $('#out').innerHTML = error ? `<p class="error">${error}</p>` : !result ? '' :
    '<table><tr><th>Node</th><th>Voltage</th></tr>' +
    Object.keys(result.names).map(n => `<tr><td>${result.names[n]}</td><td>${fmt(result.V[n], 'V')}</td></tr>`).join('') +
    '</table><table><tr><th>Part</th><th>Voltage</th><th>Current</th><th>Power absorbed</th></tr>' +
    result.rows.map(({ c, v, i, p }) => `<tr><td>${c.name}</td><td>${fmt(v, 'V')}</td><td>${fmt(i, 'A')}</td><td>${fmt(p, 'W')}</td></tr>`).join('') + '</table>';
  say(error ? 'Simulation error' : running ? 'Running. Click a switch to flip it.' : 'Click a pin to start a wire. Double-click a part to edit it.');
  document.querySelectorAll('[data-tool]').forEach(b => b.classList.toggle('on', b.dataset.tool === tool));
  $('[data-act=run]').classList.toggle('on', running);
  enhance(result);
}
const say = m => { $('#status').textContent = m; };

/* ---------- history and projects ---------- */
function persist() {
  try { localStorage.setItem(KEY, JSON.stringify(store)); }
  catch { say('Browser storage is blocked or full. Use ⭳ to export your work.'); }
}
function save() {
  const p = store.projects[store.current];
  p.data = last; p.updated = Date.now(); dirty = false;
  persist(); list();
}
function changed() {
  dirty = true;
  if (store.settings.auto) save(); else list();
  render();
}
function commit() {
  normalize();
  const now = JSON.stringify(doc);
  if (now === last) return render();
  past.push(last); future = []; last = now;
  changed();
}
function travel(from, to) {
  if (!from.length) return;
  to.push(last); last = from.pop(); doc = JSON.parse(last); sel = draft = null;
  $('#draft').setAttribute('d', '');
  changed();
}
function clean(d) {
  const num = Number.isFinite, pt = p => Array.isArray(p) && p.length === 2 && p.every(num);
  const okPart = c => Object.hasOwn(PARTS, c.type) && /^[A-Z]+\d+$/.test(c.name) && /^\w+$/.test(c.id) &&
    num(c.x) && num(c.y) && [0, 1, 2, 3].includes(c.rot) && num(c.value) && (!POSITIVE.includes(c.type) || c.value > 0) && (c.type !== 'AC' || c.freq > 0);
  if (!d.parts.every(okPart) || !d.wires.every(w => /^\w+$/.test(w.id) && pt(w.a) && pt(w.b))) throw new Error('bad file');
  return d;
}
function open(id) {
  if (dirty && !confirm('Discard unsaved changes?')) return;
  store.current = id; last = store.projects[id].data; doc = JSON.parse(last);
  doc.parts = doc.parts.filter(c => PARTS[c.type]); // drop removed part types
  last = JSON.stringify(doc); state = {}; clock = 0;
  past = []; future = []; sel = draft = null; running = dirty = false;
  $('#draft').setAttribute('d', '');
  persist(); list(); fit();
}
function create(name, data = { parts: [], wires: [] }) {
  if (dirty && !confirm('Discard unsaved changes?')) return;
  const id = uid();
  store.projects[id] = { name, data: JSON.stringify(data), updated: Date.now() };
  dirty = false;
  open(id);
}
function list() {
  const ul = $('#projects');
  ul.innerHTML = '';
  Object.entries(store.projects).sort((a, b) => b[1].updated - a[1].updated).forEach(([id, p]) => {
    const li = document.createElement('li');
    const button = (label, title, fn) => {
      const b = document.createElement('button');
      b.textContent = label; b.title = title; b.onclick = fn;
      li.append(b);
      return b;
    };
    button(p.name, 'Open', () => id !== store.current && open(id)).classList.toggle('on', id === store.current);
    button('✎', 'Rename', () => {
      const n = prompt('Project name', p.name)?.trim();
      if (n) { p.name = n; persist(); list(); }
    });
    button('⭳', 'Export', () => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([id === store.current ? last : p.data], { type: 'application/json' }));
      a.download = p.name + '.json';
      a.click();
      URL.revokeObjectURL(a.href);
    });
    button('✕', 'Delete', () => {
      if (!confirm(`Delete "${p.name}"?`)) return;
      delete store.projects[id];
      if (id !== store.current) { persist(); return list(); }
      dirty = false;
      const other = Object.keys(store.projects)[0];
      other ? open(other) : create('Untitled circuit');
    });
    ul.append(li);
  });
  $('#title').textContent = (store.projects[store.current]?.name || '') + (dirty ? ' •' : '');
}

/* ---------- editing ---------- */
const sheet = $('#sheet');
function setView() {
  const r = sheet.getBoundingClientRect();
  sheet.setAttribute('viewBox', `${view.x} ${view.y} ${(r.width || 1) / view.k} ${(r.height || 1) / view.k}`);
}
function fit() {
  render();
  const r = sheet.getBoundingClientRect(), p = ends();
  const xs = p.length ? p.map(q => q[0]) : [0, 600], ys = p.length ? p.map(q => q[1]) : [0, 400];
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  view.k = Math.max(.3, Math.min(1.5, r.width / (x1 - x0 + 160), r.height / (y1 - y0 + 160)));
  view.x = (x0 + x1) / 2 - r.width / view.k / 2;
  view.y = (y0 + y1) / 2 - r.height / view.k / 2;
  setView();
}
function world(e) {
  const r = sheet.getBoundingClientRect();
  return [view.x + (e.clientX - r.left) / view.k, view.y + (e.clientY - r.top) / view.k];
}
const snap = p => p.map(v => Math.round(v / G) * G);
// move or rotate a part, dragging attached wire ends with it
function transform(c, change) {
  const old = pins(c);
  change();
  const now = pins(c);
  doc.wires.forEach(w => ['a', 'b'].forEach(end => {
    const i = old.findIndex(p => same(p, w[end]));
    if (i >= 0) w[end] = now[i];
  }));
}
function endWire() { draft = null; $('#draft').setAttribute('d', ''); }
const selected = () => doc.parts.find(c => c.id === sel);
function edit(c) {
  if (['GND', 'VM', 'AM', 'D'].includes(c.type)) return;
  if (isSwitch(c.type)) { c.closed = !c.closed; return commit(); }
  $('#editName').textContent = c.name;
  $('#value').value = c.value;
  $('#freqRow').hidden = c.type !== 'AC';
  $('#hz').value = c.freq;
  $('#editMsg').textContent = 'Examples: 470, 4.7k, 1M, 12, 10m';
  $('#edit').showModal();
}

sheet.addEventListener('pointerdown', e => {
  e.preventDefault();
  if (e.button === 2) { endWire(); tool = 'select'; return render(); }
  const raw = world(e), p = snap(raw);
  sheet.setPointerCapture(e.pointerId);
  if (e.button === 1) { drag = { pan: raw }; return; }
  const onSomething = allPins().some(q => same(p, q)) || doc.wires.some(w => same(p, w.a) || same(p, w.b) || onWire(p, w));
  if (draft) {
    if (same(draft, p)) return endWire();
    doc.wires.push({ id: uid(), a: draft, b: p });
    if (onSomething) endWire(); else draft = p;
    return commit();
  }
  if (tool === 'wire' || (tool === 'select' && allPins().some(q => same(p, q)))) { draft = p; return; }
  if (PARTS[tool]) {
    if (doc.parts.some(c => c.x === p[0] && c.y === p[1])) return;
    let n = 1;
    while (doc.parts.some(c => c.name === PARTS[tool][0] + n)) n++;
    doc.parts.push({ id: uid(), type: tool, name: PARTS[tool][0] + n, x: p[0], y: p[1], rot: 0, value: PARTS[tool][1], freq: 1, closed: true });
    sel = doc.parts.at(-1).id;
    return commit();
  }
  const id = e.target.closest('[data-id]')?.dataset.id;
  sel = id || e.target.closest('[data-wire]')?.dataset.wire || null;
  if (id) drag = { id, from: p, before: last, moved: false };
  else if (!sel) drag = { pan: raw };
  render();
});
sheet.addEventListener('pointermove', e => {
  const raw = world(e), p = snap(raw);
  if (draft) $('#draft').setAttribute('d', path({ a: draft, b: p }));
  if (!drag) return;
  if (drag.pan) {
    view.x += drag.pan[0] - raw[0]; view.y += drag.pan[1] - raw[1];
    return setView();
  }
  const dx = p[0] - drag.from[0], dy = p[1] - drag.from[1];
  if (!drag.moved && !dx && !dy) return;
  drag.moved = true;
  doc = JSON.parse(drag.before);
  const c = selected();
  transform(c, () => { c.x += dx; c.y += dy; });
  render();
});
sheet.addEventListener('pointerup', () => {
  const d = drag;
  drag = null;
  if (!d?.id) return;
  if (d.moved) return commit();
  const c = selected(), twice = click.id === d.id && Date.now() - click.t < 400;
  if (!c) return;
  click = { id: d.id, t: Date.now() };
  if (running && isSwitch(c.type)) { c.closed = !c.closed; commit(); }
  else if (twice) edit(c);
});
sheet.addEventListener('pointercancel', () => { drag = null; doc = JSON.parse(last); render(); });
sheet.addEventListener('contextmenu', e => e.preventDefault());
sheet.addEventListener('wheel', e => {
  e.preventDefault();
  const w = world(e), r = sheet.getBoundingClientRect();
  view.k = Math.max(.3, Math.min(4, view.k * (e.deltaY < 0 ? 1.1 : 1 / 1.1)));
  view.x = w[0] - (e.clientX - r.left) / view.k;
  view.y = w[1] - (e.clientY - r.top) / view.k;
  setView();
}, { passive: false });

/* ---------- commands ---------- */
const actions = {
  side() { store.side = !store.side; $('#side').classList.toggle('closed', !store.side); persist(); },
  new() { create('Circuit ' + (Object.keys(store.projects).length + 1)); },
  import() { $('#file').click(); },
  save,
  undo: () => travel(past, future),
  redo: () => travel(future, past),
  rotate() {
    const c = selected();
    if (!c) return say('Select a part to rotate.');
    transform(c, () => { c.rot = (c.rot + 1) % 4; });
    commit();
  },
  del() {
    if (!sel) return say('Select a part or wire to delete.');
    doc.parts = doc.parts.filter(c => c.id !== sel);
    doc.wires = doc.wires.filter(w => w.id !== sel);
    sel = null;
    commit();
  },
  fit,
  theme() { store.settings.dark = $('#settings [name=dark]').checked = !store.settings.dark; applySettings(); persist(); render(); },
  settings() { $('#settings').showModal(); },
  run() { endWire(); tool = 'select'; running = true; state = {}; clock = 0; render(); },
  stop() { running = false; render(); }
};
document.addEventListener('click', e => {
  const b = e.target.closest('[data-act],[data-tool]');
  if (!b) return;
  if (b.dataset.tool) { endWire(); tool = b.dataset.tool; render(); }
  else actions[b.dataset.act]();
});
document.addEventListener('keydown', e => {
  if ($('dialog[open]')) return;
  const k = e.key.toLowerCase(), mod = e.ctrlKey || e.metaKey;
  const name = mod ? { s: 'save', z: e.shiftKey ? 'redo' : 'undo', y: 'redo' }[k] : { r: 'rotate', delete: 'del', backspace: 'del' }[k];
  if (name) { e.preventDefault(); actions[name](); }
  else if (k === 'escape') { endWire(); tool = 'select'; sel = null; render(); }
  else if (k === 'enter' && draft) { e.preventDefault(); endWire(); }
  else if (k === 'w' && !mod) { tool = 'wire'; render(); }
});
$('#edit form').addEventListener('submit', e => {
  if (e.submitter?.value === 'no') return;
  const c = selected(), v = parseValue($('#value').value);
  if (!Number.isFinite(v) || (POSITIVE.includes(c.type) && v <= 0)) {
    e.preventDefault();
    $('#editMsg').textContent = 'Enter a number such as 4.7k. This value must be above zero.';
    return;
  }
  if (c.type === 'AC') {
    const f = +$('#hz').value;
    if (!(f > 0 && f <= 10)) { e.preventDefault(); $('#editMsg').textContent = 'Frequency must be above 0 and at most 10 Hz.'; return; }
    c.freq = f;
  }
  c.value = v;
  commit();
});
function palette() {
  $('#palette').innerHTML = [['select', 'Select'], ['wire', 'Wire (W)']].map(([t, l]) => `<button data-tool="${t}">${l}</button>`).join('') +
    Object.entries(PARTS).map(([type, p]) => `<button data-tool="${type}"><svg viewBox="-44 -44 88 88"><g class="part">${symbol({ type, value: p[1], closed: false })}</g></svg>${p[3]}</button>`).join('');
}
function applySettings() {
  palette();
  document.body.classList.toggle('dark', store.settings.dark);
  $('#grid').style.display = store.settings.grid ? '' : 'none';
}
$('#settings').addEventListener('change', e => {
  store.settings[e.target.name] = e.target.checked;
  applySettings(); persist();
  if (e.target.name === 'auto' && e.target.checked && dirty) save();
  render();
});
$('#file').addEventListener('change', async e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try { create(f.name.replace(/\.json$/i, ''), clean(JSON.parse(await f.text()))); }
  catch { alert("That file is not an Ibaad's Lab project."); }
});
window.addEventListener('beforeunload', e => { if (dirty) e.preventDefault(); });

// soft light (dark theme) or shadow (light theme) that follows the cursor
document.addEventListener('pointermove', e => {
  $('#glow').style.transform = `translate(${e.clientX}px, ${e.clientY}px)`;
  $('#glow').style.opacity = 1;
}, true);
document.documentElement.addEventListener('pointerleave', () => { $('#glow').style.opacity = 0; });

/* ---------- live read-outs, inspector, tooltip, examples and effects ---------- */
let live = null, sliding = false, trace = [], lag = 0, painted = 0, before = 0;
// slider ranges: [min, max, logarithmic]
const RANGE = { R:[1,1e6,true], LAMP:[5,1000,true], C:[1e-6,.01,true], L:[.1,100,true], V:[0,24], AC:[0,24], I:[0,.1] };
const toPos = (v, [a, b, log]) => 1000 * (log ? Math.log(v / a) / Math.log(b / a) : (v - a) / (b - a));
const toVal = (s, [a, b, log]) => +(log ? a * (b / a) ** (s / 1000) : a + (b - a) * s / 1000).toPrecision(3);
const reading = c => { const r = live?.rows.find(q => q.c === c); return r && [fmt(r.v, 'V'), fmt(r.i, 'A'), fmt(r.p, 'W')]; };

function enhance(result) {
  live = result;
  if (result) {
    // colour each wire by its voltage: blue is lowest, red is highest
    const volts = Object.values(result.V), lo = Math.min(...volts), hi = Math.max(...volts);
    for (const w of doc.wires) {
      const v = result.V[result.find(key(w.a))];
      const el = sel !== w.id && v !== undefined && $(`[data-wire="${w.id}"] .wire`);
      if (el) el.style.stroke = `hsl(${220 - 220 * (v - lo) / (hi - lo || 1)} 85% 52%)`;
    }
    const supplied = result.rows.reduce((s, r) => s + Math.max(0, -r.p), 0);
    $('#hud').innerHTML = `<span>🟢 Live</span><span>⚡ ${fmt(supplied, 'W')} supplied</span><span>▲ ${fmt(hi, 'V')} peak</span><span>Low <i></i> High</span>`;
  } else $('#hud').innerHTML = `<span>${doc.parts.length} parts, ${doc.wires.length} wires</span><span>${running ? 'Fix the error shown below' : 'Press ▶ Run to power up'}</span>`;

  const c = selected(), box = $('#insp');
  box.hidden = !c;
  if (!c) { box.dataset.id = ''; return; }
  const range = RANGE[c.type], [, , unit, label] = PARTS[c.type];
  if (box.dataset.id !== c.id) {
    box.dataset.id = c.id;
    trace = [];
    box.innerHTML = '<h3></h3><div id="reads"></div><svg id="scope" viewBox="0 0 220 60" preserveAspectRatio="none"><polyline/></svg>' +
      (c.type === 'AC' ? '<label>Frequency<input type="range" id="freq" max="1000"></label>' : '') + (range ? '<input type="range" id="slide" max="1000" aria-label="Value">' : '') +
      (isSwitch(c.type) ? '<button data-act="flip">Flip switch</button> ' : '') + '<button data-act="rotate">Rotate</button> <button data-act="del">Delete</button>';
  }
  box.querySelector('h3').textContent = `${c.name} ${label}` + (unit ? `: ${fmt(c.value, unit)}` : '');
  const read = reading(c);
  box.querySelector('#reads').innerHTML = read ? read.map((v, i) => `<b><small>${['Voltage', 'Current', 'Power'][i]}</small>${v}</b>`).join('') : 'Press Run for live readings';
  if (c.type === 'AC' && !sliding) box.querySelector('#freq').value = toPos(c.freq, [.2, 5]);
  if (range && !sliding) box.querySelector('#slide').value = toPos(c.value, range);
}
$('#insp').addEventListener('input', e => { const c = selected(); sliding = true; if (e.target.id === 'freq') c.freq = toVal(+e.target.value, [.2, 5]); else c.value = toVal(+e.target.value, RANGE[c.type]); render(); });
$('#insp').addEventListener('change', () => { sliding = false; commit(); });
actions.flip = () => { const c = selected(); c.closed = !c.closed; commit(); };

sheet.addEventListener('pointermove', e => {
  const id = e.target.closest?.('[data-id]')?.dataset.id, c = !drag && doc.parts.find(p => p.id === id), read = c && reading(c), tip = $('#tip');
  tip.hidden = !read;
  if (read) { tip.textContent = `${c.name}:  ${read.join('  |  ')}`; tip.style.left = e.clientX + 16 + 'px'; tip.style.top = e.clientY + 16 + 'px'; }
});
sheet.addEventListener('pointerleave', () => { $('#tip').hidden = true; });

// sparks on every click
document.addEventListener('pointerdown', e => {
  for (let i = 0; i < 9; i++) {
    const s = document.createElement('i'), a = i * .7;
    s.className = 'spark';
    s.style.cssText = `left:${e.clientX}px;top:${e.clientY}px;--x:${Math.cos(a) * 30}px;--y:${Math.sin(a) * 30}px`;
    document.body.append(s);
    setTimeout(() => s.remove(), 600);
  }
}, true);

// device cards tilt towards the cursor
$('#devices').addEventListener('pointermove', e => {
  const b = e.target.closest?.('button');
  if (!b) return;
  const r = b.getBoundingClientRect(), x = (e.clientX - r.left) / r.width - .5, y = (e.clientY - r.top) / r.height - .5;
  b.style.transform = `perspective(300px) rotateX(${-y * 24}deg) rotateY(${x * 24}deg) scale(1.07)`;
  b.style.setProperty('--mx', (x + .5) * 100 + '%');
  b.style.setProperty('--my', (y + .5) * 100 + '%');
});
$('#devices').addEventListener('pointerout', e => {
  const b = e.target.closest?.('button');
  if (b && !b.contains(e.relatedTarget)) b.style.transform = '';
});

const part = (type, name, x, y, value, rot = 0) => ({ id: name, type, name, x, y, value, rot, freq: 1, closed: true });
const wiring = rows => rows.map(([a, b, c, d], i) => ({ id: 'w' + i, a: [a, b], b: [c, d] }));
const series = (volts, ohms, type, name, value) => ({
  parts: [part('V', 'V1', 200, 200, volts, 1), part('S', 'S1', 280, 120, 0), part('R', 'R1', 400, 120, ohms), part(type, name, 480, 200, value, 1), part('GND', 'GND1', 340, 300, 0)],
  wires: wiring([[240, 120, 200, 160], [320, 120, 360, 120], [440, 120, 480, 160], [340, 280, 480, 240], [340, 280, 200, 240]])
});
const rectifier = series(10, 1000, 'D', 'D1', 0);
Object.assign(rectifier.parts[0], { id: 'AC1', type: 'AC', name: 'AC1' });
const EXAMPLES = {
  'Lamp dimmer': series(12, 47, 'LAMP', 'LP1', 100),
  'Capacitor charging': series(12, 10000, 'C', 'C1', 1e-4),
  'Inductor current rise': series(12, 100, 'L', 'L1', 50),
  'AC half-wave rectifier': rectifier
};
function example(name) {
  const keep = doc;
  doc = JSON.parse(JSON.stringify(EXAMPLES[name]));
  normalize();
  const data = doc;
  doc = keep;
  create(name, data);
  actions.run();
}
$('#examples').innerHTML = Object.keys(EXAMPLES).map(n => `<button data-example="${n}">${n}</button>`).join('');
$('#examples').addEventListener('click', e => { if (e.target.dataset.example) example(e.target.dataset.example); });

// step capacitors, inductors and AC sources forward in time
function advance(seconds) {
  try {
    for (lag += seconds; lag >= H; lag -= H) {
      for (const { c, v, i } of solve().rows)
        if (c.type === 'C') state[c.id] = v; else if (c.type === 'L') state[c.id] = i - 1e-5 * v;
      clock += H;
    }
  } catch { lag = 0; }
}
function tick(now) {
  const dt = Math.min(.05, (now - before) / 1000 || 0), dynamic = doc.parts.some(c => ['C', 'L', 'AC'].includes(c.type));
  before = now;
  if (running) {
    if (dynamic) advance(dt);
    if (now - painted > 80) {
      painted = now;
      if (dynamic) render();
      const row = live?.rows.find(q => q.c === selected()), graph = $('#insp polyline');
      if (row && graph) {
        trace.push(row.v);
        if (trace.length > 150) trace.shift();
        const top = Math.max(1e-9, ...trace.map(Math.abs));
        graph.setAttribute('points', trace.map((v, k) => `${k * 220 / 149},${30 - v / top * 27}`).join(' '));
      }
    }
    for (const el of document.querySelectorAll('.flow')) {
      const id = el.dataset.flow, i = live?.flow[id] || 0;
      phase[id] = ((phase[id] || 0) + Math.sign(i) * (8 + 20 * Math.log10(1 + Math.abs(i) * 1000)) * dt) % 14;
      el.style.strokeDashoffset = -phase[id];
    }
  }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);

/* ---------- start ---------- */
const DEMO = {
  parts: [['V', 'V1', 200, 200, 1, 12], ['S', 'S1', 280, 120, 0, 0], ['R', 'R1', 400, 120, 0, 1000], ['R', 'R2', 480, 200, 1, 1000], ['GND', 'GND1', 340, 300, 0, 0]]
    .map(([type, name, x, y, rot, value]) => ({ id: name, type, name, x, y, rot, value, closed: true })),
  wires: [[[240, 120], [200, 160]], [[320, 120], [360, 120]], [[440, 120], [480, 160]], [[340, 280], [480, 240]], [[340, 280], [200, 240]]]
    .map(([a, b], i) => ({ id: 'w' + i, a, b }))
};
for (const k in store.settings) { const box = $(`#settings [name=${k}]`); if (box) box.checked = store.settings[k]; }
applySettings();
$('#side').classList.toggle('closed', !store.side);
new ResizeObserver(setView).observe(sheet);
if (store.projects[store.current]) open(store.current);
else create('12 V series check', DEMO);
