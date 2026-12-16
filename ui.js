/* ============================================================
   Auto Loudness — 共用介面工具（ui.js）
   零外部依賴。只放四個頁面都會用到的小工具：
   DOM 捷徑、數字格式化、響度刻度尺／增益條／進度條的繪製。
   在一般瀏覽器（沒有 chrome.* API）開啟時也能運作，只是不會存檔。
   ============================================================ */
(function (global) {
  'use strict';

  /* ── 環境 ── */
  const C = (typeof chrome !== 'undefined' && chrome && chrome.storage) ? chrome : null;

  /* ── DOM ── */
  const $ = id => document.getElementById(id);
  const $$ = sel => Array.from(document.querySelectorAll(sel));
  function el(tag, props = {}, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k === 'html') n.innerHTML = v;
      else if (k === 'style') Object.assign(n.style, v);
      else if (k.startsWith('on')) n.addEventListener(k.slice(2).toLowerCase(), v);
      else if (v !== null && v !== undefined) n.setAttribute(k, v);
    }
    n.append(...kids);
    return n;
  }

  /* ── 數字 ── */
  const isNum = x => typeof x === 'number' && Number.isFinite(x);
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const fmt = (x, d = 1) => (isNum(x) ? x.toFixed(d) : '–');
  const signed = (x, d = 1) => (isNum(x) ? (x > 0 ? '+' : '') + x.toFixed(d) : '–');
  const pct = (x, d = 0) => (isNum(x) ? Math.round(x * 100) + '%' : '–');

  /* ── 儲存（無 chrome.* 時安全降級）── */
  async function storeGet(keys) {
    if (!C) return {};
    try { return await C.storage.local.get(keys); } catch { return {}; }
  }
  async function storeSet(obj) {
    if (!C) return {};
    try { await C.storage.local.set(obj); } catch {}
  }
  async function storeRemove(keys) {
    if (!C) return;
    try { await C.storage.local.remove(keys); } catch {}
  }

  /* ── 狀態色 ── */
  // tone: 'ok' | 'hot' | 'cold' | 'warn' | 'idle' | ''
  function setPill(node, tone, text) {
    if (!node) return;
    node.className = 'pill' + (tone ? ' pill--' + tone : '');
    node.textContent = text;
  }
  function setDot(node, tone, pulse) {
    if (!node) return;
    node.className = 'dot' + (tone ? ' dot--' + tone : '') + (pulse ? ' dot--pulse' : '');
  }
  function toneFor(delta, dead = 2) {
    // delta > 0 = 內容比目標大聲（過熱）；delta < 0 = 太小聲（過冷）
    if (!isNum(delta)) return 'idle';
    if (delta >= dead) return 'hot';
    if (delta <= -dead) return 'cold';
    return 'ok';
  }

  /* ── 進度條 ── */
  // root: 容器；內含 <div class="bar"><i></i></div>
  function setBar(root, value, max, tone) {
    if (!root) return;
    const bar = root.querySelector('.bar') || root;
    const fill = bar.querySelector('i') || bar.appendChild(el('i'));
    const p = max > 0 ? clamp(value / max, 0, 1) : 0;
    fill.style.width = (p * 100).toFixed(1) + '%';
    bar.className = 'bar' + (tone ? ' bar--' + tone : '');
    const label = root.querySelector('.bar-label b');
    if (label) label.textContent = pct(p);
  }

  /* ── 響度刻度尺 ── */
  // opt: { min, max, band:[a,b], target, now, tone, ticks:[v...], scale:[l,r] }
  function paintRuler(root, opt) {
    if (!root) return;
    const { min = -40, max = -6 } = opt;
    const pos = v => clamp((v - min) / (max - min), 0, 1) * 100;
    const track = root.querySelector('.ruler__track');
    if (!track) return;

    const band = track.querySelector('.ruler__band');
    if (band) {
      if (opt.band) {
        band.style.display = '';
        band.style.left = pos(opt.band[0]) + '%';
        band.style.width = (pos(opt.band[1]) - pos(opt.band[0])) + '%';
      } else band.style.display = 'none';
    }
    const diff = track.querySelector('.ruler__diff');
    const nowEl = track.querySelector('.ruler__now');
    const tgtEl = track.querySelector('.ruler__target');

    if (isNum(opt.target)) { tgtEl.style.display = ''; tgtEl.style.left = pos(opt.target) + '%'; }
    else tgtEl.style.display = 'none';

    if (isNum(opt.now)) {
      nowEl.style.display = '';
      nowEl.style.left = pos(opt.now) + '%';
      nowEl.className = 'ruler__now' + (opt.tone && opt.tone !== 'idle' ? ' ruler__now--' + opt.tone : '');
      if (diff && isNum(opt.target)) {
        const a = pos(opt.target), b = pos(opt.now);
        diff.style.display = '';
        diff.style.left = Math.min(a, b) + '%';
        diff.style.width = Math.abs(b - a) + '%';
        diff.className = 'ruler__diff' + (opt.tone === 'cold' ? ' ruler__diff--cold' : '');
      } else diff.style.display = 'none';
    } else {
      nowEl.style.display = 'none';
      if (diff) diff.style.display = 'none';
    }
  }

  /* ── 增益條（0 為中心）── */
  // opt: { min, max, value }  value > 0 = 拉大，< 0 = 壓小
  function paintGain(root, opt) {
    if (!root) return;
    const { min = -20, max = 12 } = opt;
    const track = root.querySelector('.gain__track');
    if (!track) return;
    const zero = (0 - min) / (max - min) * 100;
    const fill = root.querySelector('.gain__fill');
    const zeroEl = root.querySelector('.gain__zero');
    if (zeroEl) zeroEl.style.left = zero + '%';
    if (!fill) return;
    if (!isNum(opt.value)) { fill.style.width = '0%'; return; }
    const v = clamp(opt.value, min, max);
    const p = (v - min) / (max - min) * 100;
    const tone = v > 0.05 ? 'cold' : v < -0.05 ? 'hot' : 'ok';
    fill.className = 'gain__fill gain__fill--' + tone;
    if (v >= 0) { fill.style.left = zero + '%'; fill.style.width = (p - zero) + '%'; }
    else { fill.style.left = p + '%'; fill.style.width = (zero - p) + '%'; }
  }

  /* ── 小工具 ── */
  const sceneLabel = (s, map) => (map && map[s]) || s || '–';
  const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

  global.AL = { C, $, $$, el, isNum, clamp, fmt, signed, pct, storeGet, storeSet, storeRemove,
                setPill, setDot, toneFor, setBar, paintRuler, paintGain, sceneLabel, debounce };
})(window);
