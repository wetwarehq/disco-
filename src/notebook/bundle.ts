import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NotebookSpec } from './types.js';

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function renderNotebookHtml(spec: NotebookSpec): string {
  const title = escapeHtml(spec.title || 'Disco Notebook');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="color-scheme" content="dark light">
  <title>${title}</title>
  <style>
    :root {
      --bg: #0b0d12;
      --surface: #131722;
      --surface-2: #1b2130;
      --border: #283146;
      --text: #eef2ff;
      --muted: #93a0bd;
      --accent: #7c8cff;
      --accent-2: #34d399;
      --warn: #fbbf24;
      --err: #f87171;
      --radius: 12px;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #f6f7fb;
        --surface: #ffffff;
        --surface-2: #eef1f7;
        --border: #d7deec;
        --text: #111827;
        --muted: #55627c;
        --accent: #4f46e5;
        --accent-2: #059669;
        --warn: #d97706;
        --err: #dc2626;
      }
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      min-height: 100dvh;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      -webkit-font-smoothing: antialiased;
    }
    body {
      padding: max(12px, env(safe-area-inset-top)) max(12px, env(safe-area-inset-right)) max(24px, env(safe-area-inset-bottom)) max(12px, env(safe-area-inset-left));
    }
    .shell { max-width: 1120px; margin: 0 auto; display: flex; flex-direction: column; gap: 12px; }
    header.topbar {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px;
      background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
      padding: 12px 16px; position: sticky; top: env(safe-area-inset-top, 0px); z-index: 20;
    }
    .title-wrap { min-width: 0; flex: 1 1 240px; }
    .title-wrap h1 { margin: 0; font-size: 1.1rem; line-height: 1.3; word-break: break-word; }
    .title-wrap p { margin: 4px 0 0; font-size: 0.85rem; color: var(--muted); }
    .toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .pill {
      display: inline-flex; align-items: center; gap: 6px; padding: 6px 10px; border-radius: 999px;
      font-size: 0.78rem; background: var(--surface-2); border: 1px solid var(--border); color: var(--muted);
    }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--muted); display: inline-block; }
    .dot.live { background: var(--accent-2); }
    .dot.sync { background: var(--warn); }
    .peers { display: inline-flex; gap: 4px; align-items: center; }
    .peer-badge {
      font-size: 0.72rem; padding: 3px 8px; border-radius: 999px; color: #fff; font-weight: 600;
    }
    button.btn {
      min-height: 44px; padding: 0 14px; border-radius: 10px; border: 1px solid var(--border);
      background: var(--surface-2); color: var(--text); font: 600 0.85rem var(--sans);
      cursor: pointer; touch-action: manipulation;
    }
    button.btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
    button.btn:active { transform: translateY(1px); }
    @media (prefers-reduced-motion: reduce) { button.btn:active { transform: none; } }

    .dag-banner {
      display: flex; flex-wrap: wrap; gap: 8px; align-items: center; font-size: 0.8rem; color: var(--muted);
      padding: 8px 12px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
    }
    .dag-banner.error { border-color: var(--err); color: var(--err); }
    .cells { display: flex; flex-direction: column; gap: 12px; }
    section.cell {
      background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
      overflow: hidden;
    }
    .cell-head {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
      padding: 10px 14px; background: var(--surface-2); border-bottom: 1px solid var(--border);
    }
    .cell-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
    .cell-title { font-weight: 650; font-size: 0.92rem; }
    .tag {
      font-family: var(--mono); font-size: 0.72rem; padding: 2px 7px; border-radius: 6px;
      background: var(--bg); border: 1px solid var(--border); color: var(--muted);
    }
    .tag.out { color: var(--accent-2); }
    .tag.dep { color: var(--accent); }
    .cell-actions { display: flex; gap: 6px; align-items: center; }
    .cell-actions button {
      min-height: 36px; min-width: 44px; padding: 0 10px; border-radius: 8px; border: 1px solid var(--border);
      background: var(--surface); color: var(--text); font-size: 0.78rem; cursor: pointer;
    }
    .cell-editor {
      border-bottom: 1px solid var(--border); background: var(--bg); padding: 10px 12px;
    }
    .cell-editor[hidden] { display: none; }
    .cell-editor textarea {
      width: 100%; min-height: 110px; resize: vertical; border: 1px solid var(--border); border-radius: 8px;
      background: var(--surface); color: var(--text); font: 0.84rem/1.45 var(--mono); padding: 10px;
    }
    .cell-body { padding: 14px; display: flex; flex-direction: column; gap: 12px; }
    .cell-error {
      padding: 10px 12px; border-radius: 8px; background: rgba(248, 113, 113, 0.14);
      border: 1px solid var(--err); color: var(--err); font-family: var(--mono); font-size: 0.82rem;
    }
    .controls-bar { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; }
    .control {
      display: flex; flex-direction: column; gap: 4px; min-width: 160px; flex: 1 1 180px;
      background: var(--surface-2); border: 1px solid var(--border); border-radius: 10px; padding: 8px 12px;
    }
    .control label { font-size: 0.78rem; color: var(--muted); display: flex; justify-content: space-between; gap: 8px; }
    .control input[type="range"] { width: 100%; min-height: 36px; accent-color: var(--accent); }
    .control select, .control input[type="number"], .table-filter {
      min-height: 40px; padding: 6px 10px; border-radius: 8px; border: 1px solid var(--border);
      background: var(--surface); color: var(--text); font: 0.85rem var(--sans);
    }
    .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
    .kpi-card {
      background: var(--surface-2); border: 1px solid var(--border); border-radius: 10px; padding: 12px;
    }
    .kpi-label { font-size: 0.76rem; color: var(--muted); }
    .kpi-value { font-size: 1.35rem; font-weight: 700; margin-top: 4px; }
    .kpi-delta { font-size: 0.78rem; color: var(--accent-2); margin-top: 2px; }

    .viz-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 8px; }
    .viz-title { font-weight: 650; font-size: 0.92rem; }
    .table-wrap { overflow-x: auto; -webkit-overflow-scrolling: touch; border: 1px solid var(--border); border-radius: 10px; }
    table.data-table { width: 100%; border-collapse: collapse; font-size: 0.84rem; }
    table.data-table th, table.data-table td {
      padding: 9px 12px; text-align: left; border-bottom: 1px solid var(--border); white-space: nowrap;
    }
    table.data-table th {
      background: var(--surface-2); font-weight: 650; cursor: pointer; user-select: none; position: sticky; top: 0;
    }
    table.data-table tr:last-child td { border-bottom: 0; }
    .svg-box {
      width: 100%; overflow-x: auto; background: var(--bg); border: 1px solid var(--border);
      border-radius: 10px; padding: 10px; position: relative;
    }
    .svg-box svg { display: block; width: 100%; height: auto; }
    .legend { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 8px; font-size: 0.78rem; color: var(--muted); }
    .legend-item { display: inline-flex; align-items: center; gap: 6px; }
    .swatch { width: 10px; height: 10px; border-radius: 3px; display: inline-block; }
    .md-view { font-size: 0.92rem; line-height: 1.55; }
    .md-view h1, .md-view h2, .md-view h3 { margin: 0.6em 0 0.35em; }
    .md-view code { font-family: var(--mono); background: var(--surface-2); padding: 1px 5px; border-radius: 5px; font-size: 0.84em; }
    .md-view pre { background: var(--bg); border: 1px solid var(--border); padding: 10px; border-radius: 8px; overflow-x: auto; }
    .tooltip {
      position: fixed; pointer-events: none; z-index: 50; background: var(--surface); color: var(--text);
      border: 1px solid var(--border); border-radius: 8px; padding: 6px 10px; font-size: 0.78rem;
      box-shadow: 0 8px 24px rgba(0,0,0,0.35);
    }
  </style>
</head>
<body>
  <div class="shell">
    <header class="topbar">
      <div class="title-wrap">
        <h1 id="nb-title">${title}</h1>
        <p id="nb-summary">${escapeHtml(spec.summary || '')}</p>
      </div>
      <div class="toolbar">
        <span class="pill" id="sync-status"><span class="dot" id="sync-dot"></span><span id="sync-label">Local</span></span>
        <span class="peers" id="peers"></span>
        <button class="btn" id="btn-add-cell" type="button">+ Cell</button>
        <button class="btn" id="btn-toggle-code" type="button">Code</button>
        <button class="btn primary" id="btn-export" type="button">Export</button>
      </div>
    </header>
    <div id="dag-banner" class="dag-banner">Reactive DAG ready</div>
    <main id="cells" class="cells"></main>
  </div>
  <div id="tooltip" class="tooltip" hidden></div>
  <script type="module" src="./runtime.js"></script>
</body>
</html>
`;
}

/**
 * Self-contained ESM browser runtime for Disco Notebooks:
 * - WET-133 Marimo: reactive DAG dependency inference, topological sort, cycle detection, UI controls,
 *   local Table / Graph (bar, line, area, scatter, pie) / Diagram (layered SVG DAG) renderers.
 * - WET-134 Rustpad: Operational Transformation over same-origin WSS (/api/notebooks/:id/ws)
 *   with live collaborator presence, cursor transforms, and offline fallback.
 */
export function renderNotebookRuntimeJs(): string {
  return `// Disco Reactive Collaborative Notebook Runtime (Marimo WET-133 + Rustpad WET-134)
const PALETTE = ['#7c8cff', '#34d399', '#fbbf24', '#f472b6', '#38bdf8', '#a78bfa', '#fb7185', '#4ade80'];
const JS_KEYWORDS = new Set([
  'await','break','case','catch','class','const','continue','debugger','default','delete',
  'do','else','enum','export','extends','false','finally','for','function','if','import',
  'in','instanceof','let','new','null','of','return','static','super','switch','this',
  'throw','true','try','typeof','undefined','var','void','while','with','yield'
]);
const BLOCKED = [
  'window','document','globalThis','self','fetch','XMLHttpRequest','WebSocket',
  'localStorage','sessionStorage','indexedDB','navigator','location','history',
  'process','require','module','exports','Function'
];

function esc(s) {
  return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// --- Rustpad OT primitives ---
function normalizeOp(op) {
  const out = [];
  for (const p of op) {
    if (p === 0 || p === '') continue;
    const prev = out[out.length - 1];
    if (typeof p === 'number' && typeof prev === 'number' && ((p > 0 && prev > 0) || (p < 0 && prev < 0))) {
      out[out.length - 1] = prev + p;
    } else if (typeof p === 'string' && typeof prev === 'string') {
      out[out.length - 1] = prev + p;
    } else {
      out.push(p);
    }
  }
  return out;
}
function baseLength(op) {
  let n = 0;
  for (const p of op) if (typeof p === 'number') n += Math.abs(p);
  return n;
}
function applyTextOp(text, op) {
  if (baseLength(op) !== text.length) throw new Error('OT length mismatch');
  const out = [];
  let idx = 0;
  for (const p of op) {
    if (typeof p === 'number') {
      if (p > 0) { out.push(text.slice(idx, idx + p)); idx += p; }
      else idx += -p;
    } else out.push(p);
  }
  return out.join('');
}
function diffToTextOp(before, after) {
  if (before === after) return before.length ? [before.length] : [];
  let pre = 0;
  const min = Math.min(before.length, after.length);
  while (pre < min && before.charCodeAt(pre) === after.charCodeAt(pre)) pre++;
  let suf = 0;
  while (suf < min - pre && before.charCodeAt(before.length - 1 - suf) === after.charCodeAt(after.length - 1 - suf)) suf++;
  const del = before.length - pre - suf;
  const ins = after.slice(pre, after.length - suf);
  const op = [];
  if (pre > 0) op.push(pre);
  if (del > 0) op.push(-del);
  if (ins.length > 0) op.push(ins);
  if (suf > 0) op.push(suf);
  return normalizeOp(op);
}
function transformTextOp(a, b) {
  if (baseLength(a) !== baseLength(b)) throw new Error('OT transform length mismatch');
  const ap = [], bp = [];
  let ia = 0, ib = 0, ca = a[ia++], cb = b[ib++];
  while (ca !== undefined || cb !== undefined) {
    if (typeof ca === 'string') { ap.push(ca); bp.push(ca.length); ca = a[ia++]; continue; }
    if (typeof cb === 'string') { ap.push(cb.length); bp.push(cb); cb = b[ib++]; continue; }
    if (ca === undefined || cb === undefined) throw new Error('OT transform exhausted');
    const la = Math.abs(ca), lb = Math.abs(cb), m = Math.min(la, lb);
    if (ca > 0 && cb > 0) { ap.push(m); bp.push(m); }
    else if (ca < 0 && cb > 0) { ap.push(-m); }
    else if (ca > 0 && cb < 0) { bp.push(-m); }
    ca = la === m ? a[ia++] : (ca > 0 ? la - m : -(la - m));
    cb = lb === m ? b[ib++] : (cb > 0 ? lb - m : -(lb - m));
  }
  return [normalizeOp(ap), normalizeOp(bp)];
}
function transformCursor(pos, op) {
  let next = pos, idx = 0;
  for (const p of op) {
    if (idx > pos) break;
    if (typeof p === 'number') {
      if (p > 0) idx += p;
      else { const d = -p; next -= idx + d <= pos ? d : (pos - idx); idx += d; }
    } else next += p.length;
  }
  return Math.max(0, next);
}

// --- Marimo DAG primitives ---
function stripSC(src) {
  const out = []; let i = 0, n = src.length;
  let lastSig = '';
  while (i < n) {
    const c = src[i], nx = src[i + 1];
    if (c === '/' && nx === '/') { out.push('  '); i += 2; while (i < n && src[i] !== '\\n') { out.push(' '); i++; } continue; }
    if (c === '/' && nx === '*') { out.push('  '); i += 2; while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { out.push(src[i] === '\\n' ? '\\n' : ' '); i++; } if (i < n) { out.push('  '); i += 2; } continue; }
    if (c === '/' && (lastSig === '' || '([{:;,=!&|?+-*%^~<>'.includes(lastSig))) {
      out.push(' '); i++; let inClass = false;
      while (i < n && src[i] !== '\\n') {
        if (src[i] === '\\\\') { out.push('  '); i += 2; continue; }
        if (src[i] === '[') inClass = true;
        else if (src[i] === ']') inClass = false;
        else if (src[i] === '/' && !inClass) { out.push(' '); i++; while (i < n && /[a-z]/i.test(src[i])) { out.push(' '); i++; } break; }
        out.push(' '); i++;
      }
      lastSig = ')';
      continue;
    }
    if (c === "'" || c === '"' || c === '\`') {
      const q = c; out.push(' '); i++;
      while (i < n) {
        if (src[i] === '\\\\') { out.push('  '); i += 2; continue; }
        if (src[i] === q) { out.push(' '); i++; break; }
        out.push(src[i] === '\\n' ? '\\n' : ' '); i++;
      }
      lastSig = ')';
      continue;
    }
    if (!/\\s/.test(c)) lastSig = c;
    out.push(c); i++;
  }
  return out.join('');
}
function collectPatternIdents(src, start, end, out) {
  const isS = (c) => /[A-Za-z_$]/.test(c), isP = (c) => /[A-Za-z0-9_$]/.test(c);
  let i = start;
  const skipWs = () => { while (i < end && /\\s/.test(src[i])) i++; };
  const skipDefault = () => {
    let d = 0;
    while (i < end) {
      const c = src[i];
      if (c === '{' || c === '(' || c === '[') d++;
      else if (c === '}' || c === ')' || c === ']') { if (d === 0) break; d--; }
      else if (c === ',' && d === 0) break;
      i++;
    }
  };
  const parsePattern = () => {
    skipWs();
    if (i >= end) return;
    if (src.startsWith('...', i)) { i += 3; skipWs(); }
    const c = src[i];
    if (c === '{') {
      i++;
      while (i < end) {
        const before = i;
        skipWs();
        if (src[i] === '}') { i++; break; }
        if (src.startsWith('...', i)) {
          i += 3; skipWs();
          if (i < end && isS(src[i])) {
            let e = i; while (e < end && isP(src[e])) e++;
            const nm = src.slice(i, e); if (nm && !JS_KEYWORDS.has(nm)) out.add(nm);
            i = e;
          }
          skipWs(); if (src[i] === ',') i++;
          if (i === before) i++;
          continue;
        }
        let keyName = null;
        if (src[i] === '[') {
          let d = 1; i++;
          while (i < end && d > 0) { if (src[i] === '[') d++; else if (src[i] === ']') d--; i++; }
        } else if (isS(src[i])) {
          let e = i; while (e < end && isP(src[e])) e++;
          keyName = src.slice(i, e); i = e;
        } else { i++; continue; }
        skipWs();
        if (src[i] === ':') { i++; parsePattern(); }
        else if (keyName && !JS_KEYWORDS.has(keyName)) out.add(keyName);
        skipWs();
        if (src[i] === '=') { i++; skipDefault(); }
        skipWs();
        if (src[i] === ',') i++;
        if (i === before) i++;
      }
    } else if (c === '[') {
      i++;
      while (i < end) {
        const before = i;
        skipWs();
        if (src[i] === ']') { i++; break; }
        if (src[i] === ',') { i++; continue; }
        parsePattern();
        skipWs();
        if (src[i] === '=') { i++; skipDefault(); }
        skipWs();
        if (src[i] === ',') i++;
        if (i === before) i++;
      }
    } else if (isS(c)) {
      let e = i; while (e < end && isP(src[e])) e++;
      const nm = src.slice(i, e); if (nm && !JS_KEYWORDS.has(nm)) out.add(nm);
      i = e;
    }
  };
  parsePattern();
  return i;
}
function extractDeclared(src) {
  const clean = stripSC(src), set = new Set();
  let depth = 0, i = 0, n = clean.length;
  const isS = (c) => /[A-Za-z_$]/.test(c), isP = (c) => /[A-Za-z0-9_$]/.test(c);
  while (i < n) {
    const c = clean[i];
    if (c === '{' || c === '(' || c === '[') { depth++; i++; continue; }
    if (c === '}' || c === ')' || c === ']') { depth = Math.max(0, depth - 1); i++; continue; }
    if (depth === 0 && isS(c)) {
      let e = i; while (e < n && isP(clean[e])) e++;
      const w = clean.slice(i, e); i = e;
      if (w === 'function' || w === 'class') {
        while (i < n && /\\s/.test(clean[i])) i++;
        if (w === 'function' && clean[i] === '*') { i++; while (i < n && /\\s/.test(clean[i])) i++; }
        if (i < n && isS(clean[i])) {
          let ne = i; while (ne < n && isP(clean[ne])) ne++;
          const nm = clean.slice(i, ne); if (nm && !JS_KEYWORDS.has(nm)) set.add(nm);
          i = ne;
        }
      } else if (w === 'const' || w === 'let' || w === 'var') {
        while (i < n) {
          while (i < n && /\\s/.test(clean[i])) i++;
          if (i >= n || clean[i] === ';') break;
          i = collectPatternIdents(clean, i, n, set);
          let d = 0;
          while (i < n) {
            const ch = clean[i];
            if (ch === '{' || ch === '(' || ch === '[') d++;
            else if (ch === '}' || ch === ')' || ch === ']') { if (d === 0) break; d--; }
            else if (d === 0 && (ch === ',' || ch === ';' || ch === '\\n')) break;
            i++;
          }
          if (clean[i] === ',') { i++; continue; }
          break;
        }
      }
      continue;
    }
    i++;
  }
  return [...set];
}
function extractRefs(src, own, known) {
  const clean = stripSC(src), refs = new Set();
  const re = /\\b([A-Za-z_$][A-Za-z0-9_$]*)\\b/g;
  let m;
  while ((m = re.exec(clean)) !== null) {
    const name = m[1];
    if (JS_KEYWORDS.has(name) || own.has(name) || !known.has(name)) continue;
    let p = m.index - 1; while (p >= 0 && /\\s/.test(clean[p])) p--;
    if (p >= 0 && clean[p] === '.') continue;
    let nx = m.index + name.length; while (nx < clean.length && /\\s/.test(clean[nx])) nx++;
    if (nx < clean.length && clean[nx] === ':' && (p < 0 || clean[p] === '{' || clean[p] === ',')) continue;
    refs.add(name);
  }
  return [...refs];
}
function buildDag(cells) {
  const exportsByCell = new Map(), producers = new Map();
  for (const c of cells) {
    const vars = c.kind === 'code' ? (c.outputs?.length ? [...new Set(c.outputs)] : extractDeclared(c.source)) : [];
    exportsByCell.set(c.id, vars);
    for (const v of vars) { const arr = producers.get(v) || []; arr.push(c.id); producers.set(v, arr); }
  }
  const duplicateDefs = [], ownerByVar = new Map();
  for (const [v, owners] of producers) {
    if (owners.length > 1) duplicateDefs.push({ variable: v, cells: owners });
    else ownerByVar.set(v, owners[0]);
  }
  const known = new Set(ownerByVar.keys());
  const depsByCell = new Map(), outgoing = new Map(), inDeg = new Map();
  for (const c of cells) { depsByCell.set(c.id, []); outgoing.set(c.id, new Map()); inDeg.set(c.id, 0); }
  for (const c of cells) {
    if (c.kind !== 'code') continue;
    const refs = extractRefs(c.source, new Set(exportsByCell.get(c.id)), known);
    const pvars = new Map();
    for (const v of refs) {
      const prod = ownerByVar.get(v);
      if (!prod || prod === c.id) continue;
      const list = pvars.get(prod) || []; list.push(v); pvars.set(prod, list);
    }
    const deps = [];
    for (const [prod, vars] of pvars) {
      deps.push(prod);
      outgoing.get(prod).set(c.id, vars);
      inDeg.set(c.id, inDeg.get(c.id) + 1);
    }
    depsByCell.set(c.id, deps);
  }
  const order = [], q = [];
  for (const c of cells) if (inDeg.get(c.id) === 0) q.push(c.id);
  while (q.length) {
    const id = q.shift(); order.push(id);
    for (const to of outgoing.get(id).keys()) {
      const d = inDeg.get(to) - 1; inDeg.set(to, d);
      if (d === 0) q.push(to);
    }
  }
  const cycles = [];
  if (order.length < cells.length) {
    const rem = cells.map(c => c.id).filter(id => !order.includes(id));
    if (rem.length) cycles.push(rem);
  }
  return { order, cycles, duplicateDefs, exportsByCell, depsByCell };
}
function rewriteReturn(source, exportReturn) {
  const clean = stripSC(source);
  let depth = 0, last = -1;
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (c === '{' || c === '(' || c === '[') { depth++; continue; }
    if (c === '}' || c === ')' || c === ']') { depth = Math.max(0, depth - 1); continue; }
    if (depth === 0 && clean.startsWith('return', i) && (i === 0 || !/[A-Za-z0-9_$]/.test(clean[i - 1])) && (i + 6 >= clean.length || !/[A-Za-z0-9_$]/.test(clean[i + 6]))) {
      last = i;
    }
  }
  if (last === -1) return source + '\\nreturn { __value: undefined, __exports: { ' + exportReturn + ' } };';
  const before = source.slice(0, last);
  const afterClean = clean.slice(last + 6);
  const semiMatch = /;+\\s*$/.exec(afterClean);
  const exprEnd = semiMatch ? last + 6 + semiMatch.index : source.length;
  const expr = source.slice(last + 6, exprEnd).trim();
  const trailing = semiMatch ? source.slice(exprEnd + 1) : '';
  return before + 'const __ret = (\\n' + (expr || 'undefined') + '\\n);\\nreturn { __value: __ret, __exports: { ' + exportReturn + ' } };' + trailing;
}
function evaluateNotebook(cells, initialControls) {
  const dag = buildDag(cells);
  const byId = new Map(cells.map(c => [c.id, c]));
  const results = new Map();
  const controls = { ...(initialControls || {}) };
  const scope = {};
  const dupSet = new Set(dag.duplicateDefs.flatMap(d => d.cells));
  const cycSet = new Set(dag.cycles.flat());
  for (const c of cells) {
    if (dupSet.has(c.id)) results.set(c.id, { cellId: c.id, controls: [], error: 'Duplicate reactive variable definition' });
    else if (cycSet.has(c.id)) results.set(c.id, { cellId: c.id, controls: [], error: 'Circular dependency detected' });
  }
  for (const id of dag.order) {
    if (results.has(id)) continue;
    const cell = byId.get(id);
    if (!cell) continue;
    if (cell.kind === 'markdown') { results.set(id, { cellId: id, value: { __kind: 'markdown', text: cell.source }, controls: [] }); continue; }
    const cellControls = [];
    const ui = {
      table: (rows, opts = {}) => ({ __kind: 'table', ...opts, rows: Array.isArray(rows) ? rows : [] }),
      graph: (spec) => ({ __kind: 'graph', ...spec }),
      diagram: (spec) => ({ __kind: 'diagram', ...spec }),
      kpi: (items, title) => ({ __kind: 'kpi', title, items }),
      md: (text) => ({ __kind: 'markdown', text: String(text) }),
      stack: (...items) => ({ __kind: 'stack', items: items.flat() }),
      slider: (key, o) => {
        const raw = controls[key]; const v = Math.min(o.max, Math.max(o.min, typeof raw === 'number' && Number.isFinite(raw) ? raw : o.defaultValue));
        controls[key] = v; cellControls.push({ __kind: 'control', controlType: 'slider', key, label: o.label, value: v, min: o.min, max: o.max, step: o.step ?? 1 }); return v;
      },
      select: (key, o) => {
        const raw = controls[key]; const v = typeof raw === 'string' && o.options.includes(raw) ? raw : o.defaultValue;
        controls[key] = v; cellControls.push({ __kind: 'control', controlType: 'select', key, label: o.label, value: v, options: o.options }); return v;
      },
      toggle: (key, o) => {
        const raw = controls[key]; const v = typeof raw === 'boolean' ? raw : o.defaultValue;
        controls[key] = v; cellControls.push({ __kind: 'control', controlType: 'toggle', key, label: o.label, value: v }); return v;
      },
      number: (key, o) => {
        const raw = controls[key]; let v = typeof raw === 'number' && Number.isFinite(raw) ? raw : o.defaultValue;
        if (o.min !== undefined) v = Math.max(o.min, v); if (o.max !== undefined) v = Math.min(o.max, v);
        controls[key] = v; cellControls.push({ __kind: 'control', controlType: 'number', key, label: o.label, value: v, min: o.min, max: o.max, step: o.step ?? 1 }); return v;
      },
    };
    const exportsList = dag.exportsByCell.get(id) || [];
    try {
      const upNames = Object.keys(scope).filter(k => !BLOCKED.includes(k) && k !== 'ui' && k !== 'controls');
      const argNames = [...BLOCKED, 'ui', 'controls', ...upNames];
      const argVals = [...BLOCKED.map(() => undefined), ui, controls, ...upNames.map(k => scope[k])];
      const exportReturn = exportsList.map(nm => JSON.stringify(nm) + ':(typeof ' + nm + "!=='undefined'?" + nm + ':undefined)').join(',');
      const fn = new Function(...argNames, '"use strict";return (function(){\\n' + rewriteReturn(cell.source, exportReturn) + '\\n})();');
      const out = fn(...argVals);
      Object.assign(scope, out?.__exports || {});
      results.set(id, { cellId: id, value: out?.__value, controls: cellControls });
    } catch (err) {
      results.set(id, { cellId: id, controls: cellControls, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { dag, results, controls };
}

const CELL_TIMEOUT_MS = 2000;
let evalWorker = null;
let evalWorkerBusy = false;
let evalRunId = 0;
let evalTimer = null;
let cancelActiveEval = null;

function disposeEvalWorker() {
  if (evalTimer) { clearTimeout(evalTimer); evalTimer = null; }
  if (evalWorker) {
    try { evalWorker.terminate(); } catch {}
    evalWorker = null;
  }
  evalWorkerBusy = false;
}

function evaluateNotebookAsync(cells, initialControls) {
  const myRun = ++evalRunId;
  if (evalWorkerBusy) disposeEvalWorker();
  if (cancelActiveEval) {
    const cancel = cancelActiveEval;
    cancelActiveEval = null;
    cancel();
  }
  const dag = buildDag(cells);
  if (typeof Worker === 'undefined') {
    return Promise.resolve({ runId: myRun, ...evaluateNotebook(cells, initialControls) });
  }
  if (!evalWorker) {
    try { evalWorker = new Worker('./eval-worker.js'); }
    catch { return Promise.resolve({ runId: myRun, ...evaluateNotebook(cells, initialControls) }); }
  }
  const results = new Map();
  const dupSet = new Set(dag.duplicateDefs.flatMap(d => d.cells));
  const cycSet = new Set(dag.cycles.flat());
  for (const c of cells) {
    if (dupSet.has(c.id)) results.set(c.id, { cellId: c.id, controls: [], error: 'Duplicate reactive variable definition' });
    else if (cycSet.has(c.id)) results.set(c.id, { cellId: c.id, controls: [], error: 'Circular dependency detected' });
  }
  const payloadCells = cells.map(c => {
    if (c.kind !== 'code' || results.has(c.id)) return { id: c.id, kind: c.kind, source: c.source };
    const exportsList = dag.exportsByCell.get(c.id) || [];
    const exportReturn = exportsList.map(nm => JSON.stringify(nm) + ':(typeof ' + nm + "!=='undefined'?" + nm + ':undefined)').join(',');
    return { id: c.id, kind: c.kind, source: c.source, rewritten: rewriteReturn(c.source, exportReturn) };
  });

  return new Promise((resolve) => {
    let settled = false;
    let currentCellId = null;
    let latestControls = { ...(initialControls || {}) };
    const skippedIds = new Set(results.keys());
    const completedIds = new Set();
    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (evalTimer) { clearTimeout(evalTimer); evalTimer = null; }
      if (cancelActiveEval === cancelThis) cancelActiveEval = null;
      evalWorkerBusy = false;
      resolve(res);
    };
    const cancelThis = () => finish({ runId: myRun, dag, results, controls: latestControls });
    cancelActiveEval = cancelThis;

    const dispatchRemaining = () => {
      if (settled || myRun !== evalRunId) return;
      const remainingIds = dag.order.filter(id => !results.has(id));
      if (remainingIds.length === 0) {
        finish({ runId: myRun, dag, results, controls: latestControls });
        return;
      }
      if (!evalWorker) {
        try { evalWorker = new Worker('./eval-worker.js'); }
        catch { finish({ runId: myRun, dag, results, controls: latestControls }); return; }
      }
      const worker = evalWorker;
      currentCellId = null;
      const armTimer = () => {
        if (evalTimer) clearTimeout(evalTimer);
        evalTimer = setTimeout(() => {
          if (settled || myRun !== evalRunId) return;
          disposeEvalWorker();
          const hungId = currentCellId || dag.order.find(id => !results.has(id));
          if (hungId) {
            skippedIds.add(hungId);
            results.set(hungId, { cellId: hungId, controls: [], error: 'Cell execution timed out after 2s (possible infinite loop).' });
            const blocked = new Set([hungId]);
            for (const id of dag.order) {
              if (results.has(id)) continue;
              const deps = dag.depsByCell.get(id) || [];
              if (deps.some(d => blocked.has(d))) {
                blocked.add(id);
                skippedIds.add(id);
                results.set(id, { cellId: id, controls: [], error: 'Skipped: upstream cell timed out.' });
              }
            }
          }
          dispatchRemaining();
        }, CELL_TIMEOUT_MS);
      };

      worker.onmessage = (ev) => {
        const msg = ev.data;
        if (!msg || msg.runId !== myRun || myRun !== evalRunId) return;
        if (msg.type === 'cell_start') {
          currentCellId = msg.cellId;
          armTimer();
        } else if (msg.type === 'cell_done') {
          completedIds.add(msg.cellId);
          results.set(msg.cellId, msg.result);
          if (msg.controls) latestControls = msg.controls;
        } else if (msg.type === 'done') {
          finish({ runId: myRun, dag, results, controls: msg.controls || latestControls });
        }
      };
      worker.onerror = () => {
        if (settled || myRun !== evalRunId) return;
        disposeEvalWorker();
        finish({ runId: myRun, ...evaluateNotebook(cells, initialControls) });
      };

      // Replay only completed ancestors needed to rebuild live JS exports (functions, Map, Set, Date) in the fresh worker.
      const neededReplay = new Set();
      const stack = [...remainingIds];
      while (stack.length > 0) {
        const cur = stack.pop();
        for (const dep of dag.depsByCell.get(cur) || []) {
          if (completedIds.has(dep) && !neededReplay.has(dep)) {
            neededReplay.add(dep);
            stack.push(dep);
          }
        }
      }
      const skipIds = dag.order.filter(id => skippedIds.has(id) || (completedIds.has(id) && !neededReplay.has(id)));

      evalWorkerBusy = true;
      armTimer();
      worker.postMessage({
        runId: myRun,
        cells: payloadCells,
        order: dag.order,
        skipIds,
        silentIds: [...neededReplay],
        controls: latestControls,
      });
    };

    dispatchRemaining();
  });
}

// --- Renderers: Markdown, Table, Graph (SVG), Diagram (SVG) ---
function renderMarkdown(text) {
  const lines = esc(text).split('\\n');
  let html = '', inList = false;
  for (const raw of lines) {
    const line = raw.replace(/\\*\\*(.+?)\\*\\*/g, '<strong>$1</strong>').replace(/\`([^\`]+)\`/g, '<code>$1</code>');
    if (line.startsWith('### ')) { if (inList) { html += '</ul>'; inList = false; } html += '<h3>' + line.slice(4) + '</h3>'; }
    else if (line.startsWith('## ')) { if (inList) { html += '</ul>'; inList = false; } html += '<h2>' + line.slice(3) + '</h2>'; }
    else if (line.startsWith('# ')) { if (inList) { html += '</ul>'; inList = false; } html += '<h1>' + line.slice(2) + '</h1>'; }
    else if (line.startsWith('- ') || line.startsWith('* ')) { if (!inList) { html += '<ul>'; inList = true; } html += '<li>' + line.slice(2) + '</li>'; }
    else if (line.trim() === '') { if (inList) { html += '</ul>'; inList = false; } }
    else { if (inList) { html += '</ul>'; inList = false; } html += '<p>' + line + '</p>'; }
  }
  if (inList) html += '</ul>';
  const div = document.createElement('div');
  div.className = 'md-view';
  div.innerHTML = html;
  return div;
}

function renderTable(out) {
  const box = document.createElement('div');
  const rows = Array.isArray(out.rows) ? out.rows : [];
  const cols = out.columns?.length ? out.columns : [...new Set(rows.flatMap(r => r && typeof r === 'object' ? Object.keys(r) : []))];
  let sortCol = null, sortDir = 1, filterText = '';

  const head = document.createElement('div'); head.className = 'viz-head';
  const title = document.createElement('span'); title.className = 'viz-title';
  title.textContent = (out.title || 'Table') + ' (' + rows.length + ')';
  const filter = document.createElement('input'); filter.className = 'table-filter'; filter.placeholder = 'Filter rows…';
  head.append(title, filter);
  box.append(head);

  const wrap = document.createElement('div'); wrap.className = 'table-wrap';
  const table = document.createElement('table'); table.className = 'data-table';
  wrap.append(table); box.append(wrap);

  const draw = () => {
    const q = filterText.trim().toLowerCase();
    let list = q ? rows.filter(r => cols.some(c => String(r?.[c] ?? '').toLowerCase().includes(q))) : [...rows];
    if (sortCol) {
      list.sort((a, b) => {
        const av = a?.[sortCol], bv = b?.[sortCol];
        if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * sortDir;
        return String(av ?? '').localeCompare(String(bv ?? '')) * sortDir;
      });
    }
    table.innerHTML = '<thead><tr>' + cols.map(c => '<th data-col="' + esc(c) + '">' + esc(c) + (sortCol === c ? (sortDir > 0 ? ' ▲' : ' ▼') : '') + '</th>').join('') + '</tr></thead><tbody>' +
      list.slice(0, 200).map(r => '<tr>' + cols.map(c => '<td>' + esc(r?.[c] ?? '') + '</td>').join('') + '</tr>').join('') + '</tbody>';
    table.querySelectorAll('th').forEach(th => th.addEventListener('click', () => {
      const c = th.dataset.col;
      if (sortCol === c) sortDir *= -1; else { sortCol = c; sortDir = 1; }
      draw();
    }));
  };
  filter.addEventListener('input', () => { filterText = filter.value; draw(); });
  draw();
  return box;
}

const tooltipEl = document.getElementById('tooltip');
function bindTip(el, text) {
  el.addEventListener('pointerenter', (e) => {
    tooltipEl.textContent = text;
    tooltipEl.hidden = false;
    tooltipEl.style.left = Math.min(window.innerWidth - 220, e.clientX + 12) + 'px';
    tooltipEl.style.top = Math.max(8, e.clientY - 36) + 'px';
  });
  el.addEventListener('pointerleave', () => { tooltipEl.hidden = true; });
}

function renderGraph(out) {
  const box = document.createElement('div');
  if (out.title) {
    const h = document.createElement('div'); h.className = 'viz-head';
    h.innerHTML = '<span class="viz-title">' + esc(out.title) + '</span>';
    box.append(h);
  }
  const series = (out.series || []).filter(s => s && Array.isArray(s.points) && s.points.length);
  const svgBox = document.createElement('div'); svgBox.className = 'svg-box';
  if (!series.length) { svgBox.textContent = 'No chart data.'; box.append(svgBox); return box; }

  const W = 720, H = 320, padL = 56, padR = 20, padT = 20, padB = 44;
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);

  if (out.type === 'pie') {
    const pts = series[0].points;
    const total = pts.reduce((a, p) => a + Math.max(0, Number(p.y) || 0), 0) || 1;
    let angle = -Math.PI / 2;
    const cx = W / 2, cy = H / 2, r = Math.min(W, H) * 0.36;
    pts.forEach((p, i) => {
      const val = Math.max(0, Number(p.y) || 0);
      const frac = val / total;
      const next = angle + frac * Math.PI * 2;
      const large = frac > 0.5 ? 1 : 0;
      const x1 = cx + r * Math.cos(angle), y1 = cy + r * Math.sin(angle);
      const x2 = cx + r * Math.cos(next), y2 = cy + r * Math.sin(next);
      const path = document.createElementNS(NS, 'path');
      path.setAttribute('d', 'M ' + cx + ' ' + cy + ' L ' + x1 + ' ' + y1 + ' A ' + r + ' ' + r + ' 0 ' + large + ' 1 ' + x2 + ' ' + y2 + ' Z');
      path.setAttribute('fill', PALETTE[i % PALETTE.length]);
      bindTip(path, String(p.label ?? p.x) + ': ' + val + ' (' + (frac * 100).toFixed(1) + '%)');
      svg.append(path);
      angle = next;
    });
    svgBox.append(svg);
    const leg = document.createElement('div'); leg.className = 'legend';
    pts.forEach((p, i) => { leg.innerHTML += '<span class="legend-item"><span class="swatch" style="background:' + PALETTE[i % PALETTE.length] + '"></span>' + esc(p.label ?? p.x) + '</span>'; });
    box.append(svgBox, leg);
    return box;
  }

  const allPts = series.flatMap(s => s.points);
  const ys = allPts.map(p => Number(p.y) || 0);
  const minY = Math.min(0, ...ys), maxY = Math.max(1, ...ys);
  const rangeY = maxY - minY || 1;
  const xCats = [...new Set(allPts.map(p => String(p.x)))];
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const yPos = (v) => padT + plotH - ((v - minY) / rangeY) * plotH;

  // Grid & Y labels
  for (let i = 0; i <= 4; i++) {
    const val = minY + (rangeY * i) / 4;
    const y = yPos(val);
    const line = document.createElementNS(NS, 'line');
    line.setAttribute('x1', padL); line.setAttribute('x2', W - padR); line.setAttribute('y1', y); line.setAttribute('y2', y);
    line.setAttribute('stroke', 'currentColor'); line.setAttribute('opacity', '0.14');
    svg.append(line);
    const lbl = document.createElementNS(NS, 'text');
    lbl.setAttribute('x', padL - 8); lbl.setAttribute('y', y + 4); lbl.setAttribute('text-anchor', 'end');
    lbl.setAttribute('fill', 'currentColor'); lbl.setAttribute('opacity', '0.65'); lbl.setAttribute('font-size', '11');
    lbl.textContent = Number.isInteger(val) ? String(val) : val.toFixed(1);
    svg.append(lbl);
  }

  const stepX = plotW / Math.max(1, xCats.length);
  xCats.forEach((cat, idx) => {
    if (xCats.length > 10 && idx % Math.ceil(xCats.length / 8) !== 0) return;
    const tx = document.createElementNS(NS, 'text');
    tx.setAttribute('x', padL + idx * stepX + stepX / 2); tx.setAttribute('y', H - 14);
    tx.setAttribute('text-anchor', 'middle'); tx.setAttribute('fill', 'currentColor'); tx.setAttribute('opacity', '0.7'); tx.setAttribute('font-size', '11');
    tx.textContent = cat.slice(0, 14);
    svg.append(tx);
  });

  series.forEach((s, si) => {
    const color = s.color || PALETTE[si % PALETTE.length];
    if (out.type === 'bar') {
      const groupW = stepX * 0.72, barW = groupW / series.length;
      s.points.forEach((p) => {
        const idx = xCats.indexOf(String(p.x));
        const x = padL + idx * stepX + (stepX - groupW) / 2 + si * barW;
        const y0 = yPos(0), y1 = yPos(Number(p.y) || 0);
        const rect = document.createElementNS(NS, 'rect');
        rect.setAttribute('x', x); rect.setAttribute('y', Math.min(y0, y1));
        rect.setAttribute('width', Math.max(4, barW - 2)); rect.setAttribute('height', Math.max(1, Math.abs(y0 - y1)));
        rect.setAttribute('rx', '3'); rect.setAttribute('fill', color);
        bindTip(rect, s.name + ' · ' + p.x + ': ' + p.y);
        svg.append(rect);
      });
    } else {
      const coords = s.points.map((p) => {
        const idx = xCats.indexOf(String(p.x));
        return [padL + idx * stepX + stepX / 2, yPos(Number(p.y) || 0), p];
      });
      if (out.type === 'line' || out.type === 'area') {
        const d = coords.map((c, i) => (i === 0 ? 'M ' : 'L ') + c[0] + ' ' + c[1]).join(' ');
        if (out.type === 'area' && coords.length) {
          const area = document.createElementNS(NS, 'path');
          area.setAttribute('d', d + ' L ' + coords[coords.length - 1][0] + ' ' + yPos(0) + ' L ' + coords[0][0] + ' ' + yPos(0) + ' Z');
          area.setAttribute('fill', color); area.setAttribute('opacity', '0.18');
          svg.append(area);
        }
        const path = document.createElementNS(NS, 'path');
        path.setAttribute('d', d); path.setAttribute('fill', 'none'); path.setAttribute('stroke', color); path.setAttribute('stroke-width', '2.5');
        svg.append(path);
      }
      coords.forEach(([x, y, p]) => {
        const dot = document.createElementNS(NS, 'circle');
        dot.setAttribute('cx', x); dot.setAttribute('cy', y); dot.setAttribute('r', out.type === 'scatter' ? '5' : '3.5');
        dot.setAttribute('fill', color);
        bindTip(dot, s.name + ' · ' + p.x + ': ' + p.y);
        svg.append(dot);
      });
    }
  });

  svgBox.append(svg);
  const leg = document.createElement('div'); leg.className = 'legend';
  series.forEach((s, i) => { leg.innerHTML += '<span class="legend-item"><span class="swatch" style="background:' + (s.color || PALETTE[i % PALETTE.length]) + '"></span>' + esc(s.name) + '</span>'; });
  box.append(svgBox, leg);
  return box;
}

function renderDiagram(out) {
  const box = document.createElement('div');
  if (out.title) {
    const h = document.createElement('div'); h.className = 'viz-head';
    h.innerHTML = '<span class="viz-title">' + esc(out.title) + '</span>';
    box.append(h);
  }
  const nodes = Array.isArray(out.nodes) ? out.nodes : [];
  const edges = Array.isArray(out.edges) ? out.edges : [];
  const svgBox = document.createElement('div'); svgBox.className = 'svg-box';
  if (!nodes.length) { svgBox.textContent = 'Empty diagram.'; box.append(svgBox); return box; }

  // Layered DAG layout (longest-path layering)
  const indeg = new Map(nodes.map(n => [n.id, 0]));
  const adj = new Map(nodes.map(n => [n.id, []]));
  for (const e of edges) {
    if (adj.has(e.from) && indeg.has(e.to)) {
      adj.get(e.from).push(e.to);
      indeg.set(e.to, indeg.get(e.to) + 1);
    }
  }
  const layer = new Map(nodes.map(n => [n.id, 0]));
  const q = nodes.filter(n => indeg.get(n.id) === 0).map(n => n.id);
  const seen = new Set(q);
  while (q.length) {
    const u = q.shift();
    for (const v of adj.get(u) || []) {
      layer.set(v, Math.max(layer.get(v), layer.get(u) + 1));
      if (!seen.has(v)) { seen.add(v); q.push(v); }
    }
  }
  const cols = new Map();
  for (const n of nodes) {
    const l = layer.get(n.id) || 0;
    const list = cols.get(l) || []; list.push(n); cols.set(l, list);
  }
  const lr = (out.layout || 'LR') === 'LR';
  const nw = 156, nh = 48, gapX = 64, gapY = 34, pad = 28;
  const pos = new Map();
  let maxX = 320, maxY = 180;
  for (const [l, list] of [...cols.entries()].sort((a, b) => a[0] - b[0])) {
    list.forEach((n, idx) => {
      const x = lr ? pad + l * (nw + gapX) : pad + idx * (nw + gapX);
      const y = lr ? pad + idx * (nh + gapY) : pad + l * (nh + gapY);
      pos.set(n.id, { x, y, n });
      maxX = Math.max(maxX, x + nw + pad);
      maxY = Math.max(maxY, y + nh + pad);
    });
  }

  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 ' + maxX + ' ' + maxY);
  svg.innerHTML = '<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#7c8cff"/></marker></defs>';

  for (const e of edges) {
    const a = pos.get(e.from), b = pos.get(e.to);
    if (!a || !b) continue;
    const x1 = lr ? a.x + nw : a.x + nw / 2, y1 = lr ? a.y + nh / 2 : a.y + nh;
    const x2 = lr ? b.x : b.x + nw / 2, y2 = lr ? b.y + nh / 2 : b.y;
    const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
    const path = document.createElementNS(NS, 'path');
    const d = lr ? 'M ' + x1 + ' ' + y1 + ' C ' + mx + ' ' + y1 + ' ' + mx + ' ' + y2 + ' ' + x2 + ' ' + y2
                 : 'M ' + x1 + ' ' + y1 + ' C ' + x1 + ' ' + my + ' ' + x2 + ' ' + my + ' ' + x2 + ' ' + y2;
    path.setAttribute('d', d); path.setAttribute('fill', 'none'); path.setAttribute('stroke', '#7c8cff'); path.setAttribute('stroke-width', '2');
    if (e.style === 'dashed') path.setAttribute('stroke-dasharray', '5,4');
    path.setAttribute('marker-end', 'url(#arrow)');
    svg.append(path);
    if (e.label) {
      const t = document.createElementNS(NS, 'text');
      t.setAttribute('x', mx); t.setAttribute('y', my - 6); t.setAttribute('text-anchor', 'middle');
      t.setAttribute('fill', 'currentColor'); t.setAttribute('opacity', '0.78'); t.setAttribute('font-size', '11');
      t.textContent = e.label;
      svg.append(t);
    }
  }

  for (const { x, y, n } of pos.values()) {
    const g = document.createElementNS(NS, 'g');
    const rect = document.createElementNS(NS, 'rect');
    rect.setAttribute('x', x); rect.setAttribute('y', y); rect.setAttribute('width', nw); rect.setAttribute('height', nh);
    rect.setAttribute('rx', n.kind === 'start' || n.kind === 'end' ? '24' : '10');
    rect.setAttribute('fill', 'var(--surface-2)'); rect.setAttribute('stroke', n.kind === 'decision' ? '#fbbf24' : '#7c8cff'); rect.setAttribute('stroke-width', '1.8');
    const text = document.createElementNS(NS, 'text');
    text.setAttribute('x', x + nw / 2); text.setAttribute('y', y + nh / 2 + 4); text.setAttribute('text-anchor', 'middle');
    text.setAttribute('fill', 'currentColor'); text.setAttribute('font-size', '12'); text.setAttribute('font-weight', '600');
    text.textContent = String(n.label || n.id).slice(0, 22);
    g.append(rect, text);
    svg.append(g);
  }
  svgBox.append(svg);
  box.append(svgBox);
  return box;
}

function renderOutput(val) {
  if (val === undefined || val === null) return null;
  if (typeof val === 'object' && val.__kind) {
    if (val.__kind === 'table') return renderTable(val);
    if (val.__kind === 'graph') return renderGraph(val);
    if (val.__kind === 'diagram') return renderDiagram(val);
    if (val.__kind === 'markdown') return renderMarkdown(val.text);
    if (val.__kind === 'kpi') {
      const wrap = document.createElement('div');
      if (val.title) { const h = document.createElement('div'); h.className = 'viz-head'; h.innerHTML = '<span class="viz-title">' + esc(val.title) + '</span>'; wrap.append(h); }
      const grid = document.createElement('div'); grid.className = 'kpi-grid';
      for (const item of val.items || []) {
        const card = document.createElement('div'); card.className = 'kpi-card';
        card.innerHTML = '<div class="kpi-label">' + esc(item.label) + '</div><div class="kpi-value">' + esc(item.value) + '</div>' + (item.delta ? '<div class="kpi-delta">' + esc(item.delta) + '</div>' : '');
        grid.append(card);
      }
      wrap.append(grid); return wrap;
    }
    if (val.__kind === 'stack') {
      const wrap = document.createElement('div'); wrap.style.display = 'flex'; wrap.style.flexDirection = 'column'; wrap.style.gap = '12px';
      for (const sub of val.items || []) { const el = renderOutput(sub); if (el) wrap.append(el); }
      return wrap;
    }
  }
  const pre = document.createElement('pre');
  pre.style.margin = '0'; pre.style.fontFamily = 'var(--mono)'; pre.style.fontSize = '0.82rem'; pre.style.overflowX = 'auto';
  pre.textContent = typeof val === 'string' ? val : JSON.stringify(val, null, 2);
  return pre;
}

// --- App State + Rustpad WebSocket Collaboration ---
let spec = { version: 1, title: 'Notebook', summary: '', cells: [], controls: {} };
let revision = 0;
let showAllCode = false;
const expandedCode = new Set();
const clientId = 'u-' + Math.random().toString(36).slice(2, 8);
const myColor = PALETTE[Math.floor(Math.random() * PALETTE.length)];
const myName = 'Peer-' + clientId.slice(2, 6).toUpperCase();
let peers = [];
let ws = null;
let rerunTimer = null;
let welcomed = false;
let inflight = null;
const pendingQueue = [];

function appIdFromPath() {
  const m = /\\/a\\/([a-z0-9-]{1,80})\\//.exec(window.location.pathname);
  return m ? m[1] : null;
}

function setSyncStatus(state, label) {
  const dot = document.getElementById('sync-dot');
  const txt = document.getElementById('sync-label');
  dot.className = 'dot' + (state === 'live' ? ' live' : state === 'sync' ? ' sync' : '');
  txt.textContent = label;
}

function renderPeers() {
  const el = document.getElementById('peers');
  el.innerHTML = peers.map(p => '<span class="peer-badge" style="background:' + esc(p.color || '#7c8cff') + '">' + esc(p.name) + '</span>').join('');
}

function flushOps() {
  if (inflight || !welcomed || !ws || ws.readyState !== WebSocket.OPEN || pendingQueue.length === 0) return;
  const next = pendingQueue.shift();
  const payload = JSON.stringify({ type: 'op', revision, op: next });
  if (payload.length > 120 * 1024) {
    pendingQueue.length = 0;
    ws.send(JSON.stringify({ type: 'hello', clientId, name: myName, color: myColor }));
    return;
  }
  inflight = next;
  ws.send(payload);
}

function sendOp(op) {
  pendingQueue.push(op);
  flushOps();
}

function scheduleRefresh() {
  if (rerunTimer) clearTimeout(rerunTimer);
  rerunTimer = setTimeout(refreshOutputsOnly, 80);
}

function rebasePendingAgainstWelcome(serverSpec) {
  const touchedText = new Set();
  const addedIds = new Set();
  const deletedIds = new Set();
  const touchedControls = new Set();
  for (const op of pendingQueue) {
    if (op.type === 'text') touchedText.add(op.cellId);
    else if (op.type === 'add_cell') { addedIds.add(op.cell.id); deletedIds.delete(op.cell.id); }
    else if (op.type === 'delete_cell') { deletedIds.add(op.cellId); addedIds.delete(op.cellId); touchedText.delete(op.cellId); }
    else if (op.type === 'control') touchedControls.add(op.key);
  }
  const merged = structuredClone(serverSpec);
  const serverCells = new Map((serverSpec.cells || []).map(c => [c.id, c]));
  const localCells = new Map((spec.cells || []).map(c => [c.id, c]));
  const nextOps = [];
  for (const id of deletedIds) {
    if (serverCells.has(id)) {
      merged.cells = merged.cells.filter(c => c.id !== id);
      nextOps.push({ type: 'delete_cell', cellId: id });
    }
  }
  for (const id of addedIds) {
    const lc = localCells.get(id);
    if (lc && !serverCells.has(id)) {
      merged.cells.push(structuredClone(lc));
      nextOps.push({ type: 'add_cell', cell: structuredClone(lc) });
    }
  }
  for (const id of touchedText) {
    const lc = localCells.get(id);
    const sc = serverCells.get(id);
    if (lc && sc && sc.source !== lc.source) {
      const target = merged.cells.find(c => c.id === id);
      if (target) target.source = lc.source;
      nextOps.push({ type: 'text', cellId: id, op: diffToTextOp(sc.source, lc.source) });
    }
  }
  for (const k of touchedControls) {
    if (k in (spec.controls || {})) {
      merged.controls = { ...(merged.controls || {}), [k]: spec.controls[k] };
      nextOps.push({ type: 'control', key: k, value: spec.controls[k] });
    }
  }
  spec = merged;
  pendingQueue.length = 0;
  inflight = null;
  for (const op of nextOps) pendingQueue.push(op);
  renderNotebook();
}

function connectCollab(roomId) {
  if (!roomId) return;
  const WS_CONNECT_TIMEOUT_MS = 8000;
  const MAX_WS_RETRIES = 6;
  let backoff = 800;
  let retries = 0;
  let paused = false;
  let connectTimer = null;
  let retryTimer = null;
  const open = () => {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
    if (ws) {
      const prev = ws;
      ws = null;
      try { prev.close(); } catch {}
    }
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = proto + '//' + window.location.host + '/api/notebooks/' + encodeURIComponent(roomId) + '/ws';
    setSyncStatus('sync', 'Connecting…');
    welcomed = false;
    let socket;
    try { socket = new WebSocket(url); ws = socket; } catch { paused = true; setSyncStatus('local', 'Local'); return; }
    connectTimer = setTimeout(() => {
      if (socket === ws && socket.readyState === WebSocket.CONNECTING) {
        try { socket.close(); } catch {}
      }
    }, WS_CONNECT_TIMEOUT_MS);
    socket.addEventListener('open', () => {
      if (socket !== ws) return;
      if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
      backoff = 800;
      retries = 0;
      paused = false;
      setSyncStatus('live', 'Live Sync');
      socket.send(JSON.stringify({ type: 'hello', clientId, name: myName, color: myColor }));
    });
    socket.addEventListener('message', (ev) => {
      if (socket !== ws) return;
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'welcome') {
        welcomed = true;
        revision = msg.revision;
        peers = msg.peers || [];
        renderPeers();
        if (pendingQueue.length === 0 && !inflight) {
          if (msg.spec) spec = msg.spec;
          renderNotebook();
        } else if (msg.spec) {
          rebasePendingAgainstWelcome(msg.spec);
          flushOps();
        }
      } else if (msg.type === 'peers') {
        peers = msg.peers || [];
        renderPeers();
      } else if (msg.type === 'op') {
        revision = msg.revision;
        if (msg.clientId === clientId) {
          inflight = null;
          flushOps();
          return;
        }
        let remote = msg.op;
        if (remote && remote.type === 'text') {
          try {
            if (inflight && inflight.type === 'text' && inflight.cellId === remote.cellId) {
              const [ni, nr] = transformTextOp(inflight.op, remote.op);
              inflight = { ...inflight, op: ni };
              remote = { ...remote, op: nr };
            }
            for (let i = 0; i < pendingQueue.length; i++) {
              const q = pendingQueue[i];
              if (q.type === 'text' && q.cellId === remote.cellId) {
                const [nq, nr] = transformTextOp(q.op, remote.op);
                pendingQueue[i] = { ...q, op: nq };
                remote = { ...remote, op: nr };
              }
            }
          } catch {
            // Length mismatch fallback: request fresh snapshot on next op or resync.
          }
        }
        const structural = applyRemoteOp(remote);
        if (structural) renderNotebook(); else scheduleRefresh();
      } else if (msg.type === 'resync' && msg.spec) {
        inflight = null;
        pendingQueue.length = 0;
        revision = msg.revision;
        spec = msg.spec;
        renderNotebook();
      }
    });
    socket.addEventListener('close', () => {
      if (socket !== ws) return;
      if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
      welcomed = false;
      if (inflight) {
        pendingQueue.unshift(inflight);
        inflight = null;
      }
      if (retries >= MAX_WS_RETRIES) {
        paused = true;
        setSyncStatus('local', 'Local mode (click to retry)');
        return;
      }
      retries++;
      setSyncStatus('local', 'Offline');
      retryTimer = setTimeout(open, backoff);
      backoff = Math.min(backoff * 1.8, 12000);
    });
  };
  const resume = () => {
    if (!paused && ws && ws.readyState <= WebSocket.OPEN) return;
    paused = false;
    retries = 0;
    backoff = 800;
    open();
  };
  window.addEventListener('online', resume);
  const pill = document.getElementById('sync-label')?.parentElement;
  if (pill) {
    pill.style.cursor = 'pointer';
    pill.addEventListener('click', () => { if (paused) resume(); });
  }
  open();
}

function applyRemoteOp(op) {
  if (op.type === 'text') {
    const cell = spec.cells.find(c => c.id === op.cellId);
    if (!cell) return false;
    cell.source = applyTextOp(cell.source, op.op);
    const ta = document.querySelector('textarea[data-cell="' + CSS.escape(op.cellId) + '"]');
    if (ta) {
      const start = transformCursor(ta.selectionStart, op.op);
      const end = transformCursor(ta.selectionEnd, op.op);
      ta.value = cell.source;
      if (document.activeElement === ta) ta.setSelectionRange(start, end);
    }
    return false;
  } else if (op.type === 'add_cell') {
    if (!spec.cells.some(c => c.id === op.cell.id)) {
      const idx = op.index === undefined ? spec.cells.length : op.index;
      spec.cells.splice(idx, 0, op.cell);
      return true;
    }
    return false;
  } else if (op.type === 'delete_cell') {
    spec.cells = spec.cells.filter(c => c.id !== op.cellId);
    return true;
  } else if (op.type === 'control') {
    spec.controls = { ...(spec.controls || {}), [op.key]: op.value };
    return false;
  }
  return false;
}

function updateDagBanner(evalRes) {
  const banner = document.getElementById('dag-banner');
  if (evalRes.dag.cycles.length || evalRes.dag.duplicateDefs.length) {
    banner.className = 'dag-banner error';
    const parts = [];
    if (evalRes.dag.cycles.length) parts.push('Cycle detected: ' + evalRes.dag.cycles.map(c => c.join(' → ')).join('; '));
    if (evalRes.dag.duplicateDefs.length) parts.push('Duplicate defs: ' + evalRes.dag.duplicateDefs.map(d => d.variable).join(', '));
    banner.textContent = parts.join(' · ');
  } else {
    banner.className = 'dag-banner';
    banner.textContent = 'Reactive DAG · ' + spec.cells.length + ' cells · order: ' + evalRes.dag.order.join(' → ');
  }
}

function controlsSignature(ctrls) {
  return JSON.stringify((ctrls || []).map(c => ({
    k: c.key, t: c.controlType, l: c.label, min: c.min, max: c.max, step: c.step, opts: c.options,
  })));
}

function buildControlsBar(ctrls) {
  const bar = document.createElement('div');
  bar.className = 'controls-bar';
  bar.dataset.controlsSig = controlsSignature(ctrls);
  for (const ctrl of ctrls) {
    const cEl = document.createElement('div'); cEl.className = 'control';
    const lbl = document.createElement('label');
    lbl.innerHTML = '<span>' + esc(ctrl.label) + '</span><strong data-control-val="' + esc(ctrl.key) + '">' + esc(ctrl.value) + '</strong>';
    cEl.append(lbl);
    if (ctrl.controlType === 'slider') {
      const inp = document.createElement('input'); inp.type = 'range'; inp.dataset.controlKey = ctrl.key;
      inp.min = ctrl.min; inp.max = ctrl.max; inp.step = ctrl.step ?? 1; inp.value = ctrl.value;
      inp.addEventListener('input', () => {
        const v = Number(inp.value);
        spec.controls[ctrl.key] = v;
        sendOp({ type: 'control', key: ctrl.key, value: v });
        refreshOutputsOnly();
      });
      cEl.append(inp);
    } else if (ctrl.controlType === 'select') {
      const sel = document.createElement('select'); sel.dataset.controlKey = ctrl.key;
      for (const opt of ctrl.options || []) {
        const o = document.createElement('option'); o.value = opt; o.textContent = opt; o.selected = opt === ctrl.value;
        sel.append(o);
      }
      sel.addEventListener('change', () => {
        spec.controls[ctrl.key] = sel.value;
        sendOp({ type: 'control', key: ctrl.key, value: sel.value });
        refreshOutputsOnly();
      });
      cEl.append(sel);
    } else if (ctrl.controlType === 'toggle') {
      const inp = document.createElement('input'); inp.type = 'checkbox'; inp.dataset.controlKey = ctrl.key; inp.checked = Boolean(ctrl.value);
      inp.style.width = '24px'; inp.style.height = '24px';
      inp.addEventListener('change', () => {
        spec.controls[ctrl.key] = inp.checked;
        sendOp({ type: 'control', key: ctrl.key, value: inp.checked });
        refreshOutputsOnly();
      });
      cEl.append(inp);
    } else if (ctrl.controlType === 'number') {
      const inp = document.createElement('input'); inp.type = 'number'; inp.dataset.controlKey = ctrl.key;
      if (ctrl.min !== undefined) inp.min = ctrl.min;
      if (ctrl.max !== undefined) inp.max = ctrl.max;
      inp.step = ctrl.step ?? 1; inp.value = ctrl.value;
      inp.addEventListener('change', () => {
        const v = Number(inp.value);
        spec.controls[ctrl.key] = v;
        sendOp({ type: 'control', key: ctrl.key, value: v });
        refreshOutputsOnly();
      });
      cEl.append(inp);
    }
    bar.append(cEl);
  }
  return bar;
}

async function refreshOutputsOnly() {
  const evalRes = await evaluateNotebookAsync(spec.cells, spec.controls || {});
  if (evalRes.runId !== evalRunId) return;
  spec.controls = evalRes.controls;
  updateDagBanner(evalRes);

  // Sync control value labels and non-focused control inputs without replacing DOM nodes.
  for (const el of document.querySelectorAll('[data-control-val]')) {
    const k = el.dataset.controlVal;
    if (k && k in spec.controls) el.textContent = String(spec.controls[k]);
  }
  for (const el of document.querySelectorAll('[data-control-key]')) {
    const k = el.dataset.controlKey;
    if (!k || !(k in spec.controls) || document.activeElement === el) continue;
    if (el.type === 'checkbox') el.checked = Boolean(spec.controls[k]);
    else el.value = String(spec.controls[k]);
  }

  for (const cell of spec.cells) {
    const sec = document.querySelector('section.cell[data-cell-id="' + CSS.escape(cell.id) + '"]');
    if (!sec) { renderNotebook(); return; }
    const res = evalRes.results.get(cell.id);
    const outs = evalRes.dag.exportsByCell.get(cell.id) || [];
    const deps = evalRes.dag.depsByCell.get(cell.id) || [];
    const meta = sec.querySelector('.cell-meta');
    if (meta) {
      meta.innerHTML = '<span class="cell-title">' + esc(cell.title || cell.id) + '</span>' +
        outs.map(v => '<span class="tag out">' + esc(v) + '</span>').join('') +
        deps.map(d => '<span class="tag dep">← ' + esc(d) + '</span>').join('');
    }
    const body = sec.querySelector('.cell-body');
    const existingBar = body?.querySelector('.controls-bar');
    const nextCtrls = res?.controls || [];
    const nextSig = controlsSignature(nextCtrls);
    const activeInsideBar = existingBar && document.activeElement && existingBar.contains(document.activeElement);
    if (body && !activeInsideBar) {
      if (nextCtrls.length === 0 && existingBar) {
        existingBar.remove();
      } else if (nextCtrls.length > 0 && (!existingBar || existingBar.dataset.controlsSig !== nextSig)) {
        const freshBar = buildControlsBar(nextCtrls);
        if (existingBar) existingBar.replaceWith(freshBar);
        else body.prepend(freshBar);
      }
    }
    const outBox = sec.querySelector('.cell-output');
    if (outBox) {
      outBox.innerHTML = '';
      if (res?.error) {
        const err = document.createElement('div'); err.className = 'cell-error'; err.textContent = res.error;
        outBox.append(err);
      } else if (res?.value !== undefined) {
        const rendered = renderOutput(res.value);
        if (rendered) outBox.append(rendered);
      }
    }
  }
}

async function renderNotebook() {
  document.getElementById('nb-title').textContent = spec.title || 'Disco Notebook';
  document.getElementById('nb-summary').textContent = spec.summary || '';
  const evalRes = await evaluateNotebookAsync(spec.cells, spec.controls || {});
  if (evalRes.runId !== evalRunId) return;
  spec.controls = evalRes.controls;
  updateDagBanner(evalRes);

  const root = document.getElementById('cells');
  const focusedId = document.activeElement?.dataset?.cell;
  const selStart = document.activeElement?.selectionStart;
  const selEnd = document.activeElement?.selectionEnd;
  root.innerHTML = '';

  for (const cell of spec.cells) {
    const res = evalRes.results.get(cell.id);
    const outs = evalRes.dag.exportsByCell.get(cell.id) || [];
    const deps = evalRes.dag.depsByCell.get(cell.id) || [];

    const sec = document.createElement('section'); sec.className = 'cell'; sec.dataset.cellId = cell.id;
    const head = document.createElement('div'); head.className = 'cell-head';
    const meta = document.createElement('div'); meta.className = 'cell-meta';
    meta.innerHTML = '<span class="cell-title">' + esc(cell.title || cell.id) + '</span>' +
      outs.map(v => '<span class="tag out">' + esc(v) + '</span>').join('') +
      deps.map(d => '<span class="tag dep">← ' + esc(d) + '</span>').join('');

    const actions = document.createElement('div'); actions.className = 'cell-actions';
    const toggleBtn = document.createElement('button'); toggleBtn.type = 'button';
    const isOpen = showAllCode || expandedCode.has(cell.id);
    toggleBtn.textContent = isOpen ? 'Hide' : 'Edit';
    toggleBtn.addEventListener('click', () => {
      if (expandedCode.has(cell.id)) expandedCode.delete(cell.id); else expandedCode.add(cell.id);
      renderNotebook();
    });
    const delBtn = document.createElement('button'); delBtn.type = 'button'; delBtn.textContent = '×'; delBtn.title = 'Delete cell';
    delBtn.addEventListener('click', () => {
      spec.cells = spec.cells.filter(c => c.id !== cell.id);
      sendOp({ type: 'delete_cell', cellId: cell.id });
      renderNotebook();
    });
    actions.append(toggleBtn, delBtn);
    head.append(meta, actions);
    sec.append(head);

    const edWrap = document.createElement('div'); edWrap.className = 'cell-editor'; edWrap.hidden = !isOpen;
    const ta = document.createElement('textarea'); ta.value = cell.source; ta.dataset.cell = cell.id; ta.spellcheck = false;
    ta.addEventListener('input', () => {
      const op = diffToTextOp(cell.source, ta.value);
      cell.source = ta.value;
      sendOp({ type: 'text', cellId: cell.id, op });
      scheduleRefresh();
    });
    edWrap.append(ta);
    sec.append(edWrap);

    const body = document.createElement('div'); body.className = 'cell-body';
    if (res?.controls?.length) {
      body.append(buildControlsBar(res.controls));
    }

    const outBox = document.createElement('div'); outBox.className = 'cell-output';
    if (res?.error) {
      const err = document.createElement('div'); err.className = 'cell-error'; err.textContent = res.error;
      outBox.append(err);
    } else if (res?.value !== undefined) {
      const rendered = renderOutput(res.value);
      if (rendered) outBox.append(rendered);
    }
    body.append(outBox);
    sec.append(body);
    root.append(sec);
  }

  if (focusedId) {
    const el = document.querySelector('textarea[data-cell="' + CSS.escape(focusedId) + '"]');
    if (el) { el.focus(); if (selStart !== undefined) el.setSelectionRange(selStart, selEnd); }
  }
}

document.getElementById('btn-toggle-code').addEventListener('click', () => { showAllCode = !showAllCode; renderNotebook(); });
document.getElementById('btn-add-cell').addEventListener('click', () => {
  const id = 'cell_' + Math.random().toString(36).slice(2, 6);
  const cell = { id, title: 'New Cell', kind: 'code', source: 'return ui.md("Edit this cell to add a table, graph, or diagram.");' };
  spec.cells.push(cell);
  expandedCode.add(id);
  sendOp({ type: 'add_cell', cell: structuredClone(cell) });
  renderNotebook();
});
document.getElementById('btn-export').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(spec, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = (spec.title || 'notebook').toLowerCase().replace(/[^a-z0-9]+/g, '-') + '.json';
  a.click();
});

async function boot() {
  try {
    const res = await fetch('./notebook.json', { signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    spec = await res.json();
  } catch (err) {
    const banner = document.getElementById('dag-banner');
    if (banner) {
      banner.className = 'dag-banner error';
      banner.textContent = 'Failed to load notebook.json: ' + (err instanceof Error ? err.message : String(err));
    }
    return;
  }
  await renderNotebook();
  const roomId = appIdFromPath();
  if (roomId) connectCollab(roomId);
}
void boot();
`;
}

export function renderNotebookEvalWorkerJs(): string {
  return `// Disco Notebook isolated cell evaluation worker (zero-CDN, same-origin)
'use strict';

const BLOCKED = [
  'window', 'document', 'globalThis', 'self', 'fetch', 'XMLHttpRequest', 'WebSocket',
  'importScripts', 'postMessage', 'close', 'Worker', 'SharedWorker', 'BroadcastChannel', 'caches',
  'localStorage', 'sessionStorage', 'indexedDB', 'navigator', 'location', 'history',
  'process', 'require', 'module', 'exports', 'Function',
];

function sanitize(value, depth) {
  const d = depth || 0;
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'string' || t === 'number' || t === 'boolean') return value;
  if (t === 'function' || t === 'symbol' || t === 'bigint') return String(value);
  if (d > 8) return '[Nested]';
  if (Array.isArray(value)) return value.map((v) => sanitize(v, d + 1));
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  if (t === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = sanitize(v, d + 1);
    return out;
  }
  return String(value);
}

self.onmessage = (ev) => {
  const msg = ev.data;
  if (!msg || typeof msg.runId !== 'number') return;
  const runId = msg.runId;
  const byId = new Map((msg.cells || []).map((c) => [c.id, c]));
  const skip = new Set(msg.skipIds || []);
  const silent = new Set(msg.silentIds || []);
  const controls = { ...(msg.controls || {}) };
  const scope = {};

  for (const id of msg.order || []) {
    if (skip.has(id)) continue;
    const cell = byId.get(id);
    if (!cell) continue;
    if (cell.kind === 'markdown') {
      self.postMessage({
        type: 'cell_done',
        runId,
        cellId: id,
        result: { cellId: id, value: { __kind: 'markdown', text: cell.source }, controls: [] },
        controls,
      });
      continue;
    }
    self.postMessage({ type: 'cell_start', runId, cellId: id });
    const cellControls = [];
    const ui = {
      table: (rows, opts = {}) => ({ __kind: 'table', ...opts, rows: Array.isArray(rows) ? rows : [] }),
      graph: (spec) => ({ __kind: 'graph', ...spec }),
      diagram: (spec) => ({ __kind: 'diagram', ...spec }),
      kpi: (items, title) => ({ __kind: 'kpi', title, items }),
      md: (text) => ({ __kind: 'markdown', text: String(text) }),
      stack: (...items) => ({ __kind: 'stack', items: items.flat() }),
      slider: (key, o) => {
        const raw = controls[key];
        const v = Math.min(o.max, Math.max(o.min, typeof raw === 'number' && Number.isFinite(raw) ? raw : o.defaultValue));
        controls[key] = v;
        cellControls.push({ __kind: 'control', controlType: 'slider', key, label: o.label, value: v, min: o.min, max: o.max, step: o.step ?? 1 });
        return v;
      },
      select: (key, o) => {
        const raw = controls[key];
        const v = typeof raw === 'string' && o.options.includes(raw) ? raw : o.defaultValue;
        controls[key] = v;
        cellControls.push({ __kind: 'control', controlType: 'select', key, label: o.label, value: v, options: o.options });
        return v;
      },
      toggle: (key, o) => {
        const raw = controls[key];
        const v = typeof raw === 'boolean' ? raw : o.defaultValue;
        controls[key] = v;
        cellControls.push({ __kind: 'control', controlType: 'toggle', key, label: o.label, value: v });
        return v;
      },
      number: (key, o) => {
        const raw = controls[key];
        let v = typeof raw === 'number' && Number.isFinite(raw) ? raw : o.defaultValue;
        if (o.min !== undefined) v = Math.max(o.min, v);
        if (o.max !== undefined) v = Math.min(o.max, v);
        controls[key] = v;
        cellControls.push({ __kind: 'control', controlType: 'number', key, label: o.label, value: v, min: o.min, max: o.max, step: o.step ?? 1 });
        return v;
      },
    };
    try {
      const upNames = Object.keys(scope).filter((k) => !BLOCKED.includes(k) && k !== 'ui' && k !== 'controls');
      const argNames = [...BLOCKED, 'ui', 'controls', ...upNames];
      const argVals = [...BLOCKED.map(() => undefined), ui, controls, ...upNames.map((k) => scope[k])];
      const fn = new Function(...argNames, '"use strict";return (function(){\\n' + cell.rewritten + '\\n})();');
      const out = fn(...argVals);
      Object.assign(scope, out?.__exports || {});
      if (!silent.has(id)) {
        self.postMessage({
          type: 'cell_done',
          runId,
          cellId: id,
          result: { cellId: id, value: sanitize(out?.__value), controls: cellControls },
          controls,
        });
      }
    } catch (err) {
      if (!silent.has(id)) {
        self.postMessage({
          type: 'cell_done',
          runId,
          cellId: id,
          result: { cellId: id, controls: cellControls, error: err instanceof Error ? err.message : String(err) },
          controls,
        });
      }
    }
  }
  self.postMessage({ type: 'done', runId, controls });
};
`;
}

export function writeNotebookBundle(dir: string, spec: NotebookSpec): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), renderNotebookHtml(spec), 'utf8');
  writeFileSync(join(dir, 'runtime.js'), renderNotebookRuntimeJs(), 'utf8');
  writeFileSync(join(dir, 'eval-worker.js'), renderNotebookEvalWorkerJs(), 'utf8');
  writeFileSync(join(dir, 'notebook.json'), JSON.stringify(spec, null, 2), 'utf8');
}
