/* 音量測試：合成三種測試音，量出它的響度（與內容腳本同一套 K 加權量測），
   讓使用者調到「舒服」的程度，把結果存成目標響度。
   介面：刻度尺（標出舒適區與距離）+ 即時波形回饋 + 音量位準計。 */
const $ = id => document.getElementById(id);
const SR = 48000, LEVEL_MIN = -34, LEVEL_MAX = -10;
const REL_DEFAULT = { speech: 0, music: 1, action: -2, short: 0 };
const COMFORT = [-22, -18];            // 舒適區（LUFS）

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const db2lin = d => Math.pow(10, d / 20);
const msToLufs = ms => -0.691 + 10 * Math.log10(Math.max(ms, 1e-12));
const ABS_GATE_MS = Math.pow(10, (-70 + 0.691) / 10);
const meanOf = a => { let s = 0; for (const x of a) s += x; return s / a.length; };
function gatedLufs(blocks) {
  const a = blocks.filter(m => m > ABS_GATE_MS);
  if (!a.length) return null;
  const m1 = meanOf(a);
  const b = a.filter(m => m > m1 * 0.1);
  return msToLufs(meanOf(b.length ? b : a));
}
function makeCurve(knee) { // 與內容腳本相同的軟限幅曲線
  const N = 2048, top = 0.97, r = top - knee, a = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const x = (i / (N - 1)) * 2 - 1, ax = Math.abs(x);
    a[i] = Math.sign(x) * (ax <= knee ? ax : knee + r * Math.tanh((ax - knee) / r));
  }
  return a;
}
const el = (tag, props = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined) continue;
    if (k === 'class' || k === 'className') n.className = v;
    else if (k === 'text' || k === 'textContent') n.textContent = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(n.style, v);
    else if (k === 'value') n.value = v;
    else if (k === 'ariaLabel') n.setAttribute('aria-label', v);
    else n.setAttribute(k, v === true ? '' : v);
  }
  n.append(...kids);
  return n;
};

/* ───────── 測試音合成（固定亂數種子，每次都一樣） ───────── */
function rng(seed) {
  let a = seed >>> 0;
  return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
function biquad(type, f0, Q) { // RBJ 低通/高通，就地濾波
  const w = 2 * Math.PI * f0 / SR, c = Math.cos(w), al = Math.sin(w) / (2 * Q);
  const lp = type === 'lp';
  const b0 = lp ? (1 - c) / 2 : (1 + c) / 2, b1 = lp ? 1 - c : -(1 + c), b2 = b0;
  const a0 = 1 + al, a1 = -2 * c, a2 = 1 - al;
  const B0 = b0 / a0, B1 = b1 / a0, B2 = b2 / a0, A1 = a1 / a0, A2 = a2 / a0;
  return x => {
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < x.length; i++) {
      const y = B0 * x[i] + B1 * x1 + B2 * x2 - A1 * y1 - A2 * y2;
      x2 = x1; x1 = x[i]; y2 = y1; y1 = y; x[i] = y;
    }
    return x;
  };
}
function normalize(x, peak) {
  let m = 0;
  for (let i = 0; i < x.length; i++) m = Math.max(m, Math.abs(x[i]));
  const k = peak / (m || 1);
  for (let i = 0; i < x.length; i++) x[i] *= k;
  return x;
}
const SECS = 8, N = SR * SECS;

/* 人聲：聲門脈衝（有諧波）激發三段共振峰（母音），加上子音的噪音與停頓。
   舊版是「白噪音 → 帶通」，只有嘶嘶聲、沒有諧波與共振峰，聽起來像壞掉，
   響度也不像人聲（諧波少 → K 加權後偏低）。 */
function genSpeech() {
  const x = new Float32Array(N), r = rng(7);
  const VOW = {                                   // 母音：[F1, F2, F3]
    a: [730, 1090, 2440], e: [530, 1840, 2480], i: [300, 2290, 3010],
    o: [570, 840, 2410], u: [320, 870, 2240], n: [280, 1200, 2400]
  };
  const BW = [90, 110, 160];                      // 共振峰頻寬（男聲）
  const PH = [                                    // 三個樂句：[子音, 母音]
    [[null, 'a'], ['s', 'i'], [null, 'e'], ['t', 'o'], [null, 'u']],
    [['s', 'a'], [null, 'i'], ['t', 'e'], [null, 'o'], [null, 'n']],
    [[null, 'a'], ['s', 'i'], [null, 'e'], ['t', 'u'], [null, 'a']]
  ];
  /* 時間軸：子音 45~65ms、母音 150~220ms、句間停頓 0.30~0.45s；樂句循環使用直到填滿 */
  const segs = [];
  let t = 0.08, pi = 0;
  while (t < SECS - 0.35) {
    const ph = PH[pi++ % PH.length];
    for (const [c, v] of ph) {
      if (t > SECS - 0.35) break;
      if (c) { const d = 0.045 + r() * 0.02; segs.push({ t, d, c }); t += d; }
      const d = 0.15 + r() * 0.07; segs.push({ t, d, v }); t += d;
    }
    t += 0.30 + r() * 0.15;
  }
  /* 每個樣本的母音、子音、包絡 */
  const vIdx = new Int8Array(N).fill(-1), vList = [];
  const cType = new Int8Array(N), cEnv = new Float32Array(N), env = new Float32Array(N);
  const atk = 0.022 * SR, rel = 0.035 * SR;
  for (const s of segs) {
    const i0 = Math.round(s.t * SR), n = Math.round(s.d * SR);
    for (let i = 0; i < n; i++) {
      const j = i0 + i; if (j >= N) break;
      const a = Math.min(1, i / atk) * Math.min(1, (n - i) / rel);
      if (s.v) { if (!vList.includes(VOW[s.v])) vList.push(VOW[s.v]); vIdx[j] = vList.indexOf(VOW[s.v]); env[j] = a; }
      else { cType[j] = (s.c === 's' || s.c === 'sh') ? 1 : 2; cEnv[j] = 0.5 * a; }
    }
  }
  /* 聲門脈衝：基頻 122Hz、整句緩降、微微顫動；用低通把單點脈衝磨成聲門波（不然會像「喀」聲、波峰因數過大） */
  const imp = new Float32Array(N);
  let ph = 0;
  for (let i = 0; i < N; i++) {
    const tt = i / SR;
    const f0 = 122 * (1 - 0.10 * tt / SECS) * (1 + 0.02 * Math.sin(2 * Math.PI * 4.6 * tt)) * (1 + 0.004 * (r() - 0.5));
    ph += f0 / SR;
    if (ph >= 1) { ph -= 1; imp[i] += 1; }
    imp[i] += (r() - 0.5) * 0.012;                // 氣音
  }
  biquad('lp', 900, 0.707)(imp); biquad('lp', 900, 0.9)(imp); biquad('lp', 900, 0.9)(imp);
  /* 子音噪音：齒音再亮一級（但不要太刺） */
  const nz = new Float32Array(N), r2 = rng(31);
  for (let i = 0; i < N; i++) nz[i] = r2() * 2 - 1;
  biquad('hp', 1800, 0.707)(nz);
  const nzS = new Float32Array(nz);
  biquad('hp', 2600, 0.707)(nzS); biquad('lp', 9000, 0.707)(nzS);
  /* 三段共振峰濾波（係數隨母音變化，每 32 個樣本更新一次） */
  const res = [0, 1, 2].map(() => ({ y1: 0, y2: 0, a1: 0, a2: 0, g: 0.05 }));
  const cur = [700, 1150, 2500], Fw = [1, 0.5, 0.28];
  const tune = (f, k) => {
    const rr = Math.exp(-Math.PI * BW[k] / SR), w = 2 * Math.PI * f / SR;
    res[k].a1 = 2 * rr * Math.cos(w); res[k].a2 = -rr * rr; res[k].g = 1 - rr;
  };
  cur.forEach(tune);
  const vox = new Float32Array(N), cons = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    if ((i & 31) === 0) {
      const target = vIdx[i] >= 0 ? vList[vIdx[i]] : null;
      for (let k = 0; k < 3; k++) {
        if (target) cur[k] += (target[k] - cur[k]) * 0.25;
        tune(cur[k], k);
      }
    }
    const exc = imp[i] * env[i];
    let s = 0;
    for (let k = 0; k < 3; k++) {
      const o = res[k];
      const y = o.g * exc + o.a1 * o.y1 + o.a2 * o.y2;
      o.y2 = o.y1; o.y1 = y;
      s += y * Fw[k];
    }
    vox[i] = s;
    if (cType[i] === 1) cons[i] = nzS[i] * cEnv[i];
    else if (cType[i] === 2) cons[i] = nz[i] * cEnv[i] * 0.6;
  }
  /* 分開設定電平：母音主體、子音只是點綴（不然又會變成一片嘶聲） */
  const gainTo = (a, rms) => {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[i] * a[i];
    const k = rms / (Math.sqrt(s / a.length) || 1);
    for (let i = 0; i < a.length; i++) a[i] *= k;
  };
  gainTo(vox, 0.1);
  gainTo(cons, 0.011);
  for (let i = 0; i < N; i++) x[i] = vox[i] + cons[i];
  biquad('hp', 70, 0.707)(x);                     // 去掉直流偏移
  let mx = 0;
  for (let i = 0; i < N; i++) mx = Math.max(mx, Math.abs(x[i]));
  const k = 0.5 / (mx || 1);
  for (let i = 0; i < N; i++) x[i] *= k;
  return x;
}
function genMusic() { // Am – C – F – G 的和弦，每秒一次撥奏，尾音首尾相接
  const x = new Float32Array(N);
  const chords = [[220.00, 261.63, 329.63], [261.63, 329.63, 392.00], [174.61, 220.00, 261.63], [196.00, 246.94, 293.66]];
  const bass = [110.00, 130.81, 87.31, 98.00];
  for (let c = 0; c < 4; c++) for (let k = 0; k < 2; k++) {
    const i0 = Math.floor((c * 2 + k) * SR), len = Math.floor(1.6 * SR);
    const add = (f, amp) => {
      for (let i = 0; i < len; i++) {
        const t = i / SR, env = (1 - Math.exp(-t / 0.012)) * Math.exp(-t * 2.2), ph = 2 * Math.PI * f * t;
        x[(i0 + i) % N] += amp * env * (Math.sin(ph) + 0.35 * Math.sin(2 * ph) + 0.12 * Math.sin(3 * ph));
      }
    };
    chords[c].forEach(f => add(f, 0.22));
    add(bass[c], 0.3);
  }
  return normalize(x, 0.5);
}
/* 遊戲／爆炸：低頻爆炸（頻率下滑的正弦）＋敲擊暫態＋背景隆隆。
   舊版是「白噪音爆音」，聽起來只是「嘶」一聲，不像爆炸也沒有低頻衝擊。 */
function genAction() {
  const x = new Float32Array(N), r = rng(11);
  /* 背景：極低頻隆隆（噪音連續低通兩次） */
  const rumble = new Float32Array(N);
  for (let i = 0; i < N; i++) rumble[i] = r() * 2 - 1;
  biquad('lp', 90, 0.707)(rumble); biquad('lp', 90, 0.707)(rumble);
  for (let i = 0; i < N; i++) x[i] = rumble[i] * 2.4;
  /* 一次爆炸：90→30Hz 的下滑正弦＋短促噪音裂聲＋長尾 */
  const boom = (at, amp, f0, f1, len) => {
    const i0 = Math.round(at * SR), n = Math.round(len * SR);
    const nz = new Float32Array(n);
    for (let i = 0; i < n; i++) nz[i] = r() * 2 - 1;
    biquad('lp', 2600, 0.707)(nz);
    let ph = 0;
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      const f = f1 + (f0 - f1) * Math.exp(-t / 0.09);
      ph += 2 * Math.PI * f / SR;
      const body = Math.min(1, t / 0.006) * Math.exp(-t / (len * 0.32));
      const crack = nz[i] * Math.exp(-t / 0.035);
      const j = (i0 + i) % N;
      x[j] += amp * body * (Math.sin(ph) + 0.22 * Math.sin(2 * ph)) + amp * 0.45 * crack;
    }
  };
  boom(0.9, 1.0, 92, 30, 1.5);
  boom(3.1, 0.75, 110, 42, 1.0);
  boom(4.9, 1.0, 84, 28, 1.7);
  boom(6.9, 0.65, 125, 48, 0.9);
  return normalize(x, 0.5);
}
const sGet = async keys => (window.chrome?.storage?.local ? await window.chrome.storage.local.get(keys) : {});
const sSet = async obj => { if (window.chrome?.storage?.local) await window.chrome.storage.local.set(obj); };
const toBuffer = x => { const b = new AudioBuffer({ numberOfChannels: 2, length: x.length, sampleRate: SR }); b.copyToChannel(x, 0); b.copyToChannel(x, 1); return b; };

// 與擴充功能量測相同的鏈：K 加權 → 左右聲道功率相加 → 區塊門檻平均
async function measure(buf) {
  const len = Math.max(1, Math.ceil(buf.duration * SR));   // 內建錄音可能是 44.1kHz 立體聲，離線渲染統一在 SR
  const off = new OfflineAudioContext(2, len, SR);
  const src = off.createBufferSource(); src.buffer = buf;
  const hp = off.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 38.13547; hp.Q.value = 0.5003;
  const sh = off.createBiquadFilter(); sh.type = 'highshelf'; sh.frequency.value = 1681.974; sh.gain.value = 3.9998;
  src.connect(hp); hp.connect(sh); sh.connect(off.destination); src.start();
  const out = await off.startRendering();
  const L = out.getChannelData(0), R = out.getChannelData(1), bs = SR / 10, blocks = [];
  for (let o = 0; o + bs <= L.length; o += bs) {
    let s = 0;
    for (let i = 0; i < bs; i++) s += L[o + i] * L[o + i] + R[o + i] * R[o + i];
    blocks.push(s / bs);
  }
  return gatedLufs(blocks);
}
// 內建錄音：sounds/<file>.wav（也接受 .ogg / .mp3 / .m4a，見 sounds/README.md）。
// 有檔案就用真人的聲音；沒有就退回合成音。
const real = {};
function realUrl(name) {
  try { return window.chrome?.runtime?.getURL ? chrome.runtime.getURL('sounds/' + name) : null; } catch { return null; }
}
async function loadSound(k) {
  for (const ext of ['wav', 'ogg', 'mp3', 'm4a']) {
    const url = realUrl((k.file || k.kind) + '.' + ext);
    if (!url) break;
    try {
      const r = await fetch(url);
      if (!r.ok) continue;
      const b = await ensureCtx().decodeAudioData(await r.arrayBuffer());
      real[k.kind] = (k.file || k.kind) + '.' + ext;
      return b;
    } catch { /* 解不開就試下一種 */ }
  }
  return toBuffer(k.gen());
}

/* ───────── 播放（多接一個 Analyser 節點做波形回饋，不影響輸出） ───────── */
let ac = null, shaper = null, current = null, analyser = null, waveData = null;
function ensureCtx() {
  if (!ac) {
    ac = new AudioContext({ sampleRate: SR });
    shaper = ac.createWaveShaper(); shaper.oversample = '2x'; shaper.curve = makeCurve(0.5);
    shaper.connect(ac.destination);
    analyser = ac.createAnalyser(); analyser.fftSize = 2048; analyser.smoothingTimeConstant = 0.2;
    const mute = ac.createGain(); mute.gain.value = 0;      // 分支：只量不聽
    analyser.connect(mute); mute.connect(ac.destination);
    waveData = new Uint8Array(analyser.fftSize);
  }
  if (ac.state !== 'running') ac.resume();
  return ac;
}
const sounds = {};
function startSound(kind, level) {
  stopSound();
  const c = ensureCtx(), s = sounds[kind];
  const src = c.createBufferSource(); src.buffer = s.buf; src.loop = true;
  const g = c.createGain(); g.gain.value = 0;
  src.connect(g); g.connect(shaper); g.connect(analyser); src.start();
  g.gain.setTargetAtTime(db2lin(level - s.raw), c.currentTime, 0.06);
  current = { kind, src, g };
}
function setLevel(level) {
  if (current) current.g.gain.setTargetAtTime(db2lin(level - sounds[current.kind].raw), ac.currentTime, 0.05);
}
function stopSound() {
  if (!current) return;
  const { src, g } = current; current = null;
  g.gain.setTargetAtTime(0, ac.currentTime, 0.04);
  setTimeout(() => { try { src.stop(); } catch {} src.disconnect(); g.disconnect(); }, 220);
}
document.addEventListener('visibilitychange', () => { if (document.hidden) { stopSound(); refreshButtons(); } });
window.addEventListener('pagehide', stopSound);

/* ───────── 介面 ───────── */
const KINDS = [
  { kind: 'speech', title: '① 人聲', tag: '必做', desc: '像聽人說話、Podcast、教學影片。按「播放」後，調到你覺得聽起來舒服、不吃力也不刺耳的大小。', def: -26, gen: genSpeech, file: 'voice' },
  { kind: 'music', title: '② 音樂', tag: '選做', desc: '像聽歌、MV、背景音樂。可以跳過，沿用預設（比人聲略大一點）。', def: -25, gen: genMusic, file: 'music' },
  { kind: 'action', title: '③ 遊戲／爆炸聲', tag: '選做', desc: '含突然的大聲效果音，像遊戲實況、電影預告。請調到「爆音出現時也不會嚇到」的程度。', def: -27, gen: genAction, file: 'game' },
];
const results = {};
let saved = null;       // 目前已儲存的 settings.target
const ui = {};          // kind -> { level, ramp, render() }

function toneWord(v) {
  return v < -30 ? '很小聲' : v < -26 ? '小聲' : v < -22 ? '偏小' : v < -18 ? '適中' : v < -14 ? '偏大' : '很大聲';
}
function describe(v) {
  const lvl = Math.round((v - LEVEL_MIN) / (LEVEL_MAX - LEVEL_MIN) * 9) + 1;
  return `第 ${lvl} 級・${toneWord(v)}`;
}
function startFor(k) {
  if (saved?.mode === 'manual' && Number.isFinite(saved.base)) {
    return clamp(saved.base + (k.kind === 'speech' ? 0 : (saved.rel?.[k.kind] ?? REL_DEFAULT[k.kind])), LEVEL_MIN, LEVEL_MAX);
  }
  return k.def;
}

/* ───────── 刻度尺：目前位置、舒適區、距離 ───────── */
const scalePos = v => clamp((v - LEVEL_MIN) / (LEVEL_MAX - LEVEL_MIN), 0, 1) * 100;
function paintScale(st) {
  const v = st.level;
  const p = scalePos(v);
  const now = st.nodes.now;
  now.style.left = p + '%';
  const tooLoud = v > COMFORT[1], tooQuiet = v < COMFORT[0];
  now.className = 'scale__now' + (tooLoud ? ' scale__now--hot' : tooQuiet ? ' scale__now--cold' : ' scale__now--ok');

  const gap = st.nodes.gap;
  if (tooLoud || tooQuiet) {
    const edge = tooLoud ? COMFORT[1] : COMFORT[0];
    const a = scalePos(edge), b = scalePos(v);
    gap.style.display = '';
    gap.style.left = Math.min(a, b) + '%';
    gap.style.width = Math.abs(b - a) + '%';
    gap.className = 'scale__gap' + (tooLoud ? '' : ' scale__gap--cold');
  } else gap.style.display = 'none';

  const state = st.nodes.state;
  state.className = 'scale__state ' + (tooLoud ? 'is-hot' : tooQuiet ? 'is-cold' : 'is-ok');
  const dist = tooLoud ? v - COMFORT[1] : tooQuiet ? COMFORT[0] - v : 0;
  state.querySelector('.lvl').textContent = toneWord(v);
  state.querySelector('.dist').innerHTML = tooLoud
    ? '比舒適區大聲 <b>' + dist.toFixed(1) + ' dB</b>（再小聲一點）'
    : tooQuiet ? '比舒適區小聲 <b>' + dist.toFixed(1) + ' dB</b>（再大聲一點）'
    : '<b>在舒適區內 ✓</b> 就是這個大小';
  st.nodes.num.textContent = v.toFixed(1) + ' LUFS';
}

/* ───────── 波形回饋 ───────── */
function drawWave(card) {
  const cv = card.canvas, ctx = card.gfx;
  const w = cv.clientWidth, h = cv.clientHeight;
  if (!w || !h) return;
  const dpr = window.devicePixelRatio || 1;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
    cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  if (!current || current.kind !== card.kind) { card.peak = 0; return; }

  analyser.getByteTimeDomainData(waveData);
  const COLS = 96, step = Math.floor(waveData.length / COLS);
  const mid = h / 2;
  // 淡色殘影＝上一幀，做出移動感
  ctx.fillStyle = 'rgba(127,143,166,.30)';
  ctx.beginPath();
  let peak = 0;
  for (let c = 0; c < COLS; c++) {
    let lo = 255, hi = 0;
    for (let i = c * step; i < (c + 1) * step; i++) {
      const v = waveData[i];
      if (v < lo) lo = v; if (v > hi) hi = v;
    }
    const x = (c + 0.5) * (w / COLS);
    const a = (hi - 128) / 128, b = (lo - 128) / 128;
    ctx.rect(x - w / COLS / 2, mid - Math.max(Math.abs(a), Math.abs(b)) * mid * 0.95, w / COLS, Math.max(Math.abs(a), Math.abs(b)) * mid * 0.95);
    peak = Math.max(peak, Math.abs(a), Math.abs(b));
  }
  ctx.fill();

  // 本幀
  ctx.fillStyle = 'rgba(47,109,246,.85)';
  ctx.beginPath();
  for (let c = 0; c < COLS; c++) {
    let lo = 255, hi = 0;
    for (let i = c * step; i < (c + 1) * step; i++) {
      const v = waveData[i];
      if (v < lo) lo = v; if (v > hi) hi = v;
    }
    const x = (c + 0.5) * (w / COLS);
    const a = (hi - 128) / 128, b = (lo - 128) / 128;
    ctx.rect(x - w / COLS / 2, mid - Math.max(Math.abs(a), Math.abs(b)) * mid * 0.95, w / COLS, Math.max(Math.abs(a), Math.abs(b)) * mid * 0.95);
  }
  ctx.fill();

  card.peak = peak;
  const meter = card.meter;
  const db = peak > 0.0001 ? 20 * Math.log10(peak) : -60;
  const pct = clamp((db + 60) / 60, 0, 1);
  meter.style.width = (pct * 100).toFixed(1) + '%';
  meter.style.background = db > -3 ? 'var(--hot)' : db > -12 ? 'var(--warn)' : 'var(--ok)';
}

let raf = null;
function loop() {
  for (const k in ui) {
    const card = ui[k];
    if (!card.canvas) continue;
    const active = current && current.kind === k;
    if (active) drawWave(card);
    else {
      card.gfx.clearRect(0, 0, card.canvas.width, card.canvas.height);
      card.meter.style.width = '0%';
      card.idle.classList.remove('hidden');
    }
    if (active) card.idle.classList.add('hidden');
  }
  raf = requestAnimationFrame(loop);
}

function buildCard(k) {
  const st = { level: startFor(k), ramp: 0, kind: k.kind };
  ui[k.kind] = st;

  const playBtn = el('button', { className: 'btn btn--primary', textContent: '▶ 播放', disabled: true });
  const rampBtn = el('button', { className: 'btn', textContent: '從小聲慢慢調大', disabled: true });
  const slider = el('input', { type: 'range', min: LEVEL_MIN, max: LEVEL_MAX, step: 0.5, value: st.level, ariaLabel: k.title + '音量' });
  const label = el('b'), num = el('span');
  const downBtn = el('button', { className: 'btn', textContent: '再小 1' }), upBtn = el('button', { className: 'btn', textContent: '再大 1' });
  const okBtn = el('button', { className: 'btn btn--primary', textContent: '這個音量剛好 ✓' });
  const result = el('div', { className: 'result' });

  /* 刻度尺 */
  const ticks = el('div', { className: 'scale__ticks' });
  for (let i = 0; i <= 8; i++) ticks.append(el('i', { style: { left: (i / 8 * 100) + '%' } }));
  const comfort = el('div', { className: 'scale__comfort', style: { left: scalePos(COMFORT[0]) + '%', width: (scalePos(COMFORT[1]) - scalePos(COMFORT[0])) + '%' } });
  const gap = el('div', { className: 'scale__gap', style: { display: 'none' } });
  const now = el('div', { className: 'scale__now' });
  const track = el('div', { className: 'scale__track' }, comfort, gap, ticks, now);
  const nums = el('div', { className: 'scale__nums' }, el('span', { textContent: '−34 LUFS' }), el('span', { textContent: '舒適區 −22～−18' }), el('span', { textContent: '−10 LUFS' }));
  const stateLine = el('div', { className: 'scale__state' }, el('span', { className: 'lvl' }), el('span', { className: 'dist' }));
  const scale = el('div', { className: 'scale' }, track, nums, stateLine);

  /* 波形 */
  const canvas = el('canvas');
  const idle = el('div', { className: 'wave__idle', textContent: '按「播放」看波形' });
  const waveBox = el('div', { className: 'wave__box' }, canvas, idle);
  const meter = el('i');
  const meterBox = el('div', { className: 'wave__meter' }, meter);
  const wave = el('div', { className: 'wave' }, waveBox, meterBox);

  const descNode = el('p', { className: 'card__desc', textContent: k.desc });
  const card = el('section', { className: 'card', id: 'card-' + k.kind },
    el('div', { className: 'card__head' }, el('div', { className: 'card__title', textContent: k.title }), el('span', { className: 'pill pill--idle', textContent: k.tag })),
    descNode,
    el('div', { className: 'btn-row' }, playBtn, rampBtn),
    slider,
    el('div', { className: 'meta' }, label, num),
    scale,
    wave,
    el('div', { className: 'btn-row' }, downBtn, upBtn, okBtn),
    result);
  $('cards').append(card);

  st.nodes = { now, gap, state: stateLine, num };
  st.desc = descNode;
  st.canvas = canvas; st.meter = meter; st.idle = idle;
  st.gfx = canvas.getContext('2d');

  const playing = () => current?.kind === k.kind;
  st.render = () => {
    slider.value = st.level;
    label.textContent = describe(st.level);
    num.textContent = st.level.toFixed(1) + ' LUFS';
    playBtn.textContent = playing() ? '⏸ 暫停' : '▶ 播放';
    rampBtn.textContent = st.ramp ? '停止漸大' : '從小聲慢慢調大';
    paintScale(st);
  };
  const stopRamp = () => { clearInterval(st.ramp); st.ramp = 0; };
  const set = v => { st.level = clamp(v, LEVEL_MIN, LEVEL_MAX); setLevel(st.level); st.render(); };

  playBtn.onclick = () => {
    if (playing()) { stopSound(); stopRamp(); } else { stopAllRamps(); startSound(k.kind, st.level); }
    refreshButtons();
  };
  rampBtn.onclick = () => {
    if (st.ramp) { stopRamp(); st.render(); return; }
    stopAllRamps();
    st.level = LEVEL_MIN; startSound(k.kind, st.level);
    st.ramp = setInterval(() => {
      if (st.level >= LEVEL_MAX) { stopRamp(); } else { st.level = Math.min(LEVEL_MAX, st.level + 0.25); setLevel(st.level); }
      st.render();
    }, 300);
    refreshButtons();
  };
  slider.oninput = () => { stopRamp(); set(Number(slider.value)); };
  downBtn.onclick = () => { stopRamp(); set(st.level - 1); };
  upBtn.onclick = () => { stopRamp(); set(st.level + 1); };
  okBtn.onclick = () => {
    stopRamp(); stopSound();
    results[k.kind] = st.level;
    card.classList.add('done');
    result.textContent = '✓ 已記錄：' + describe(st.level) + '（' + st.level.toFixed(1) + ' LUFS）';
    refreshButtons(); renderSummary();
    const next = document.querySelector('#cards .card:not(.done)');
    (next || $('summary')).scrollIntoView({ behavior: 'smooth', block: 'center' });
  };
  st.enable = () => { playBtn.disabled = false; rampBtn.disabled = false; };
  st.render();
}
function stopAllRamps() { for (const k in ui) { clearInterval(ui[k].ramp); ui[k].ramp = 0; } }
function refreshButtons() { for (const k in ui) ui[k].render(); }

const fmtRel = d => (d > 0 ? '+' : '') + d.toFixed(1);
function renderSummary() {
  const r = results;
  if (r.speech == null) { $('sum-text').textContent = '完成「① 人聲」後，這裡會顯示你的設定。'; $('save').disabled = true; $('rr').hidden = true; $('rr-scale').hidden = true; return; }
  const parts = [`人聲基準 ${r.speech.toFixed(1)} LUFS（${describe(r.speech)}）`];
  parts.push(r.music != null ? `音樂 ${fmtRel(clamp(r.music - r.speech, -6, 6))} dB` : '音樂：沿用預設');
  parts.push(r.action != null ? `遊戲／爆炸聲 ${fmtRel(clamp(r.action - r.speech, -8, 4))} dB` : '遊戲：沿用預設');
  $('sum-text').textContent = parts.join('　・　');
  $('save').disabled = false;
  paintResultRuler();
}

/* 結果一覽：三個測試音在同一把刻度尺上 */
function paintResultRuler() {
  const rr = $('rr'), sc = $('rr-scale');
  const r = results;
  if (r.speech == null) { rr.hidden = true; sc.hidden = true; return; }
  rr.hidden = false; sc.hidden = false;
  const comfort = rr.querySelector('.rr-comfort');
  comfort.style.left = scalePos(COMFORT[0]) + '%';
  comfort.style.width = (scalePos(COMFORT[1]) - scalePos(COMFORT[0])) + '%';
  rr.querySelectorAll('.rr-mark, .rr-lab').forEach(n => n.remove());
  const names = { speech: '人聲', music: '音樂', action: '遊戲' };
  const colors = { speech: 'var(--accent)', music: 'var(--cold)', action: 'var(--hot)' };
  for (const key of Object.keys(names)) {
    if (r[key] == null) continue;
    const p = scalePos(r[key]);
    rr.append(el('div', { class: 'rr-mark', style: { left: p + '%', background: colors[key] } }));
    rr.append(el('div', { class: 'rr-lab', style: { left: p + '%' }, textContent: names[key] + ' ' + r[key].toFixed(1) }));
  }
}

/* ───────── 儲存 ─────────
   目標存到「目前的輸出裝置」：未指定時是共用的 settings.target；選了耳機／喇叭就存進
   settings.device.targets[裝置]，兩邊互不影響（讀寫的純邏輯在 core.js）。 */
const ALC = () => window.ALCore;
function devName(dev) {
  return dev && dev !== 'default' ? (ALC()?.DEVICES?.[dev]?.label || dev) : '';
}
async function saveTarget(base, rel) {
  const { settings = {}, model = {} } = await sGet(['settings', 'model']);
  const dev = ALC()?.deviceOf ? ALC().deviceOf(settings) : 'default';
  const t = { mode: 'manual', base: Math.round(base * 2) / 2, rel, at: Date.now() };
  if (dev !== 'default') {
    settings.device = { ...(settings.device || {}) };
    settings.device.targets = { ...(settings.device.targets || {}), [dev]: t };
  } else {
    settings.target = t;
  }
  settings.learn = $('learn').checked;
  if (model.seedG) { model.g = clamp((model.g || 0) - model.seedG, -10, 10); model.seedG = 0; } // 舊的「整體偏好」改由測試結果取代
  await sSet({ settings, model });
  saved = t;
  refreshCurrent();
}
$('save').onclick = async () => {
  const r = results;
  if (r.speech == null) return;
  const rel = {};
  if (r.music != null) rel.music = clamp(r.music - r.speech, -6, 6);
  if (r.action != null) rel.action = clamp(r.action - r.speech, -8, 4);
  await saveTarget(r.speech, rel);
  $('msg').textContent = '✓ 已儲存。下一支影片開始套用；覺得不對隨時可以回來重測。';
};
$('num-apply').onclick = async () => {
  const v = clamp(Number($('num').value) || -20, -30, -8);
  await saveTarget(v, saved?.rel || {});
  $('msg').textContent = '✓ 已套用 ' + v.toFixed(1) + ' LUFS';
};
$('to-auto').onclick = async () => {
  const { settings = {} } = await sGet('settings');
  const dev = ALC()?.deviceOf ? ALC().deviceOf(settings) : 'default';
  let curTarget = settings.target;
  if (dev !== 'default' && settings.device?.targets?.[dev]) {
    curTarget = settings.device.targets[dev];
    if (curTarget) curTarget.mode = 'auto';
  } else if (settings.target) settings.target.mode = 'auto';
  await sSet({ settings });
  saved = curTarget || null;
  refreshCurrent();
  $('msg').textContent = '已恢復成自動：依你的使用習慣推算目標響度。';
};

async function refreshCurrent() {
  const { settings = {} } = await sGet('settings');
  const dev = ALC()?.deviceOf ? ALC().deviceOf(settings) : 'default';
  // 裝置版：選了耳機／喇叭就讀它自己的目標，沒設過沿用共用目標
  const curTarget = ALC()?.targetForDevice ? ALC().targetForDevice(settings, dev) : settings.target;
  saved = curTarget && Object.keys(curTarget).length ? curTarget : null;
  const dn = devName(dev);
  $('learn').checked = settings.learn !== false;
  const pill = $('cur-pill');
  if (saved?.mode === 'manual') {
    pill.className = 'pill pill--ok'; pill.textContent = dn ? dn + '・手動' : '手動';
    const rel = saved.rel || {};
    $('cur-text').textContent =
      (dn ? `目前裝置：${dn}。` : '') +
      `人聲基準 ${saved.base.toFixed(1)} LUFS（${describe(saved.base)}）；音樂 ${fmtRel(rel.music ?? REL_DEFAULT.music)} dB；遊戲 ${fmtRel(rel.action ?? REL_DEFAULT.action)} dB。`;
    $('num').value = saved.base;
    $('to-auto').hidden = false;
  } else {
    pill.className = 'pill pill--idle'; pill.textContent = dn ? dn + '・自動' : '自動';
    $('cur-text').textContent = (dn ? `目前裝置：${dn}。` : '') +
      '目前依你最初幾支影片的習慣推算，並從你的調整中學習。做完測試後會改成你指定的音量。';
    $('to-auto').hidden = true;
  }
}

/* ───────── 啟動 ───────── */
(async () => {
  await refreshCurrent();
  for (const k of KINDS) buildCard(k);
  renderSummary();
  if (!raf) loop();
  for (const k of KINDS) { // 載入（內建錄音優先，沒有才合成）並量測，完成後才開放播放
    const buf = await loadSound(k);
    sounds[k.kind] = { buf, raw: await measure(buf) };
    if (real[k.kind] && ui[k.kind].desc) ui[k.kind].desc.textContent = k.desc + '（使用內建錄音檔 sounds/' + real[k.kind] + '）';
    ui[k.kind].enable();
  }
})();
