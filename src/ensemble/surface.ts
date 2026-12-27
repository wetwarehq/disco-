import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EnsembleRoom } from './types.js';

export type PercivalCellKind = 'markdown' | 'datalog' | 'plot' | 'jax';

export interface PercivalNotebookCell {
  id: string;
  kind: PercivalCellKind;
  title?: string;
  source: string;
}

export interface EnsembleSurfaceSpec {
  room: EnsembleRoom;
  title?: string;
  cells?: PercivalNotebookCell[];
}

export function defaultEnsembleCells(room: EnsembleRoom): PercivalNotebookCell[] {
  const topic = room.topic ?? `Ensemble room ${room.id}`;
  return [
    {
      id: 'intro',
      kind: 'markdown',
      title: 'Room Overview',
      source: `# ${topic}\nRoom \`${room.id}\` · Participants: ${room.participants.join(', ') || 'none'}`,
    },
    {
      id: 'facts',
      kind: 'datalog',
      title: 'Percival Datalog Query [A2H]',
      source: [
        '% Declarative facts & rules evaluated reactively in a local Web Worker',
        ...room.participants.map((p, i) => `participant("${p.replace(/"/g, '')}", ${i + 1}).`),
        `room("${room.id}", "${room.status}").`,
        'active_member(Name, Order) :- participant(Name, Order).',
      ].join('\n'),
    },
    {
      id: 'compute',
      kind: 'jax',
      title: 'JAX.js Tensor Kernel [Aa]',
      source: [
        '// Pure-JS / @jax-js/jax compatible numerical kernel (WebGPU -> WASM -> CPU)',
        'const xs = [0, 1, 2, 3, 4, 5];',
        'const ys = xs.map((x) => Number((Math.sin(x * 0.7) * x + 1).toFixed(3)));',
        'return { points: xs.map((x, i) => ({ x, y: ys[i] })), mean: ys.reduce((a, b) => a + b, 0) / ys.length };',
      ].join('\n'),
    },
    {
      id: 'viz',
      kind: 'plot',
      title: 'Reactive Plot [A2H]',
      source: 'plot(compute.points, { x: "x", y: "y", label: "Ensemble Signal" })',
    },
  ];
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function safeJsonScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

/**
 * Local Web Worker script that evaluates Percival-style Datalog facts/rules
 * without any external CDN dependencies (Discord Activity CSP-safe).
 */
export const PERCIVAL_WORKER_JS = `function parseAtom(text) {
  const m = /^([a-z_][a-z0-9_]*)\\((.*)\\)\\.?$/i.exec(text.trim());
  if (!m) return null;
  const args = m[2].trim() ? m[2].split(',').map((s) => s.trim()) : [];
  return { predicate: m[1], args };
}
function isVar(term) {
  return /^[A-Z_][A-Za-z0-9_]*$/.test(term);
}
function unquote(term) {
  return term.replace(/^"|"$/g, '');
}
function factKey(f) {
  return f.predicate + '(' + f.args.join('\\u0000') + ')';
}
self.onmessage = (event) => {
  const { id, source } = event.data || {};
  try {
    const facts = [];
    const rules = [];
    for (const raw of String(source || '').split(/\\r?\\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('%')) continue;
      if (line.includes(':-')) {
        const [headRaw, bodyRaw] = line.split(':-').map((s) => s.trim());
        const head = parseAtom(headRaw);
        const body = parseAtom(bodyRaw.replace(/\\.$/, ''));
        if (head && body) rules.push({ head, body });
      } else {
        const atom = parseAtom(line);
        if (atom) facts.push({ predicate: atom.predicate, args: atom.args.map(unquote) });
      }
    }
    const all = facts.slice();
    const seen = new Set(all.map(factKey));
    const derived = [];
    for (let iter = 0; iter < 32; iter++) {
      let added = false;
      for (const rule of rules) {
        for (const f of all.slice()) {
          if (f.predicate !== rule.body.predicate || f.args.length !== rule.body.args.length) continue;
          const env = {};
          let ok = true;
          for (let i = 0; i < rule.body.args.length; i++) {
            const term = rule.body.args[i];
            if (term === '_') continue;
            if (isVar(term)) {
              if (term in env && env[term] !== f.args[i]) { ok = false; break; }
              env[term] = f.args[i];
            } else if (unquote(term) !== f.args[i]) {
              ok = false; break;
            }
          }
          if (!ok) continue;
          const projected = rule.head.args.map((t) => {
            if (t === '_' || (isVar(t) && !(t in env))) {
              throw new Error('Unbound variable in rule head: ' + t);
            }
            return isVar(t) ? env[t] : unquote(t);
          });
          const next = { predicate: rule.head.predicate, args: projected };
          const key = factKey(next);
          if (!seen.has(key)) {
            seen.add(key);
            all.push(next);
            derived.push(next);
            added = true;
          }
        }
      }
      if (!added) break;
    }
    self.postMessage({ id, ok: true, facts, derived });
  } catch (err) {
    self.postMessage({ id, ok: false, error: err && err.message ? err.message : String(err) });
  }
};
`;

/**
 * Renders a self-contained, mobile-first, zero-CDN Discord Activity HTML surface
 * combining Percival ([A2H]) reactive Datalog/plot cells, JAX.js ([Aa]) compute,
 * and same-origin proxied rustpad ([A2A:nl]) / sshx ([A2A:code]) links.
 */
export function renderEnsembleSurfaceHtml(spec: EnsembleSurfaceSpec): string {
  const { room } = spec;
  const title = spec.title ?? room.topic ?? `Ensemble ${room.id}`;
  const cells = spec.cells ?? defaultEnsembleCells(room);
  const padPath = `/ensemble/pad/${encodeURIComponent(room.rustpadDocId)}`;
  // Never embed room.sshxUrl in published static HTML: sshx URLs carry the
  // writable session credential in their path/fragment. Authorized users paste
  // the ephemeral /ensemble terminal link locally at runtime.

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>${escapeHtml(title)} — [agent]ensemble</title>
  <style>
    :root { color-scheme: dark; --bg: #0b0e14; --panel: #131924; --border: #253045; --fg: #e8eef7; --muted: #8ea0ba; --accent: #7cc4ff; }
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; min-height: 100dvh; background: var(--bg); color: var(--fg); font: 15px/1.5 system-ui, -apple-system, sans-serif; }
    body { padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left); display: flex; flex-direction: column; }
    header { padding: 14px 16px; border-bottom: 1px solid var(--border); display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; }
    header h1 { margin: 0; font-size: 16px; font-weight: 600; }
    .meta { font-size: 12px; color: var(--muted); }
    nav { display: flex; gap: 8px; padding: 10px 16px; border-bottom: 1px solid var(--border); overflow-x: auto; }
    nav button, .btn { min-height: 44px; padding: 0 14px; border-radius: 10px; border: 1px solid var(--border); background: var(--panel); color: var(--fg); font: inherit; cursor: pointer; touch-action: manipulation; }
    nav button[aria-selected="true"] { border-color: var(--accent); color: var(--accent); }
    main { flex: 1; padding: 16px; display: grid; gap: 14px; max-width: 960px; width: 100%; margin: 0 auto; }
    .cell { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 14px; }
    .cell-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    textarea { width: 100%; min-height: 110px; background: #0a0e16; color: var(--fg); border: 1px solid var(--border); border-radius: 8px; padding: 10px; font: 13px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; }
    pre { margin: 10px 0 0; padding: 10px; background: #0a0e16; border-radius: 8px; overflow-x: auto; font-size: 12px; }
    svg.plot { width: 100%; height: 220px; display: block; background: #0a0e16; border-radius: 8px; touch-action: none; }
    iframe.surface-frame { width: 100%; min-height: 62dvh; border: 1px solid var(--border); border-radius: 12px; background: #0a0e16; }
    .hidden { display: none; }
    @media (prefers-reduced-motion: reduce) { * { transition: none !important; animation: none !important; } }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>${escapeHtml(title)}</h1>
      <div class="meta">Room <code>${escapeHtml(room.id)}</code> · Backend: <span id="jax-backend">detecting…</span></div>
    </div>
    <button class="btn" id="run-all" type="button">Run Notebook</button>
  </header>
  <nav role="tablist">
    <button role="tab" data-tab="notebook" aria-selected="true" type="button">Percival + JAX.js</button>
    <button role="tab" data-tab="pad" aria-selected="false" type="button">Pad [A2A:nl]</button>
    <button role="tab" data-tab="terminal" aria-selected="false" type="button">Terminal [A2A:code]</button>
  </nav>
  <main id="tab-notebook"></main>
  <main id="tab-pad" class="hidden">
    <iframe class="surface-frame" src="${escapeHtml(padPath)}" title="Collaborative rustpad"></iframe>
  </main>
  <main id="tab-terminal" class="hidden">
    <section class="cell">
      <div class="cell-head">Shared sshx terminal [A2A:code]</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px;">
        <input id="sshx-url-input" type="url" placeholder="Paste ephemeral /ensemble terminal URL" style="flex:1;min-width:220px;min-height:44px;padding:0 12px;border-radius:10px;border:1px solid var(--border);background:#0a0e16;color:var(--fg);font:inherit;" />
        <button class="btn" id="sshx-connect" type="button">Connect</button>
      </div>
      <iframe id="sshx-frame" class="surface-frame hidden" title="Collaborative sshx terminal"></iframe>
    </section>
  </main>
  <script id="ensemble-notebook-data" type="application/json">${safeJsonScript({ roomId: room.id, cells })}</script>
  <script>
    (async function () {
      const data = JSON.parse(document.getElementById('ensemble-notebook-data').textContent || '{}');
      const cells = Array.isArray(data.cells) ? data.cells : [];
      const backendEl = document.getElementById('jax-backend');
      const hwBackend = navigator.gpu ? 'webgpu' : (typeof WebAssembly !== 'undefined' ? 'wasm' : 'cpu');
      let jaxMod = null;
      try {
        jaxMod = await import('./vendor/jax.js');
      } catch (_) {
        jaxMod = null;
      }
      const backend = jaxMod ? ('jax-js (' + hwBackend + ')') : 'cpu (js fallback)';
      backendEl.textContent = backend;

      const root = document.getElementById('tab-notebook');
      const worker = typeof Worker !== 'undefined' ? new Worker('./worker.js') : null;
      const outputs = {};

      function renderPlot(svg, points, opts) {
        while (svg.firstChild) svg.removeChild(svg.firstChild);
        if (!Array.isArray(points) || points.length === 0) return;
        const xKey = (opts && opts.x) || 'x';
        const yKey = (opts && opts.y) || 'y';
        const w = 600, h = 220, pad = 28;
        svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
        const xs = points.map((p) => Number(p && p[xKey]) || 0);
        const ys = points.map((p) => Number(p && p[yKey]) || 0);
        const minX = Math.min(...xs), maxX = Math.max(...xs) || 1;
        const minY = Math.min(...ys), maxY = Math.max(...ys) || 1;
        const sx = (x) => pad + ((x - minX) / (maxX - minX || 1)) * (w - pad * 2);
        const sy = (y) => h - pad - ((y - minY) / (maxY - minY || 1)) * (h - pad * 2);
        const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
        poly.setAttribute('fill', 'none');
        poly.setAttribute('stroke', '#7cc4ff');
        poly.setAttribute('stroke-width', '2.5');
        poly.setAttribute('points', points.map((p) => sx(Number(p && p[xKey]) || 0) + ',' + sy(Number(p && p[yKey]) || 0)).join(' '));
        svg.appendChild(poly);
      }

      const nodes = new Map();
      for (const cell of cells) {
        const box = document.createElement('section');
        box.className = 'cell';
        const head = document.createElement('div');
        head.className = 'cell-head';
        head.textContent = (cell.title || cell.id) + ' · ' + cell.kind;
        box.appendChild(head);
        const ta = document.createElement('textarea');
        ta.value = cell.source;
        box.appendChild(ta);
        let out;
        if (cell.kind === 'plot') {
          out = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
          out.setAttribute('class', 'plot');
        } else {
          out = document.createElement('pre');
        }
        box.appendChild(out);
        root.appendChild(box);
        nodes.set(cell.id, { cell, ta, out });
      }

      function runAll() {
        for (const key of Object.keys(outputs)) delete outputs[key];
        for (const [id, entry] of nodes.entries()) {
          const src = entry.ta.value;
          if (entry.cell.kind === 'markdown') {
            entry.out.textContent = src;
          } else if (entry.cell.kind === 'datalog' && worker) {
            worker.postMessage({ id, source: src });
          } else if (entry.cell.kind === 'jax') {
            try {
              const fn = new Function('jax', src);
              const res = fn(jaxMod);
              outputs[id] = res;
              entry.out.textContent = JSON.stringify({ backend, result: res }, null, 2);
            } catch (err) {
              delete outputs[id];
              entry.out.textContent = 'Error: ' + (err && err.message ? err.message : String(err));
            }
          }
        }
        for (const [, entry] of nodes.entries()) {
          if (entry.cell.kind === 'plot') {
            const src = entry.ta.value.trim();
            if (!src) {
              renderPlot(entry.out, []);
              continue;
            }
            try {
              const keys = Object.keys(outputs).filter((k) => /^[a-z_$][a-z0-9_$]*$/i.test(k));
              const vals = keys.map((k) => outputs[k]);
              const plotFn = (points, opts) => ({ points: Array.isArray(points) ? points : [], opts: opts || {} });
              const res = new Function('plot', 'outputs', ...keys, 'return (' + src + ')')(plotFn, outputs, ...vals);
              const pts = res && Array.isArray(res.points) ? res.points : (Array.isArray(res) ? res : []);
              renderPlot(entry.out, pts, res && res.opts);
            } catch (_) {
              renderPlot(entry.out, []);
            }
          }
        }
      }

      if (worker) {
        worker.onmessage = (event) => {
          const msg = event.data || {};
          const entry = nodes.get(msg.id);
          if (!entry) return;
          entry.out.textContent = msg.ok ? JSON.stringify(msg, null, 2) : 'Error: ' + msg.error;
        };
      }

      document.getElementById('run-all').addEventListener('click', runAll);
      const sshxBtn = document.getElementById('sshx-connect');
      if (sshxBtn) {
        sshxBtn.addEventListener('click', () => {
          const input = document.getElementById('sshx-url-input');
          const frame = document.getElementById('sshx-frame');
          const raw = (input && input.value || '').trim();
          if (!raw) return;
          if (raw.startsWith('https://') || raw.startsWith('/ensemble/sshx/')) {
            frame.src = raw;
            frame.classList.remove('hidden');
          }
        });
      }
      for (const btn of document.querySelectorAll('nav button[data-tab]')) {
        btn.addEventListener('click', () => {
          const tab = btn.getAttribute('data-tab');
          for (const b of document.querySelectorAll('nav button[data-tab]')) {
            b.setAttribute('aria-selected', b === btn ? 'true' : 'false');
          }
          for (const panel of document.querySelectorAll('main[id^="tab-"]')) {
            panel.classList.toggle('hidden', panel.id !== 'tab-' + tab);
          }
        });
      }
      runAll();
    })();
  </script>
</body>
</html>
`;
}

/** Write a complete static Percival + JAX.js Activity bundle to `dir` for `publishApp`. */
export function writeEnsembleSurface(dir: string, spec: EnsembleSurfaceSpec): { files: string[] } {
  mkdirSync(dir, { recursive: true });
  const cells = spec.cells ?? defaultEnsembleCells(spec.room);
  const html = renderEnsembleSurfaceHtml({ ...spec, cells });
  writeFileSync(join(dir, 'index.html'), html, 'utf8');
  writeFileSync(join(dir, 'worker.js'), PERCIVAL_WORKER_JS, 'utf8');
  writeFileSync(join(dir, 'notebook.json'), JSON.stringify({ roomId: spec.room.id, cells }, null, 2), 'utf8');
  return { files: ['index.html', 'worker.js', 'notebook.json'] };
}
