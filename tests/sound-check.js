// 驗證 calibrate.js 的三個合成音（零外部依賴）：數值健全性 + 諧波結構 + 粗略響度
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'calibrate.js'), 'utf8');

const SR = 48000, SECS = 8, N = SR * SECS;
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
function rng(seed) {
  let a = seed >>> 0;
  return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
function biquad(type, f0, Q) {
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

function grab(name) {
  const i = src.indexOf('function ' + name + '(');
  if (i < 0) throw new Error('not found: ' + name);
  const j = src.indexOf('\n}\n', i);
  if (j < 0) throw new Error('end not found: ' + name);
  return src.slice(i, j + 3);
}
const code = ['genSpeech', 'genMusic', 'genAction'].map(grab).join('\n');
const make = new Function('SR', 'SECS', 'N', 'clamp', 'rng', 'biquad', 'normalize',
  code + '\nreturn { genSpeech, genMusic, genAction };')(SR, SECS, N, clamp, rng, biquad, normalize);

// 粗略 K 加權（38Hz 高通 + 1.7kHz +4dB 高頻擱架）→ 100ms 區塊 → 絕對門檻平均
function kWeight(x) {
  const y = Float32Array.from(x);
  biquad('hp', 38.13547, 0.5003)(y);
  // 高頻擱架（RBJ high shelf），近似 BS.1770
  const f0 = 1681.974, gain = 4, Q = 0.7071;
  const A = Math.pow(10, gain / 40), w = 2 * Math.PI * f0 / SR, c = Math.cos(w), s = Math.sin(w);
  const al = s / (2 * Q), k = 2 * Math.sqrt(A) * al;
  const b0 = A * ((A + 1) + (A - 1) * c + k), b1 = -2 * A * ((A - 1) + (A + 1) * c), b2 = A * ((A + 1) + (A - 1) * c - k);
  const a0 = (A + 1) - (A - 1) * c + k, a1 = 2 * ((A - 1) - (A + 1) * c), a2 = (A + 1) - (A - 1) * c - k;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < y.length; i++) {
    const out = (b0 / a0) * y[i] + (b1 / a0) * x1 + (b2 / a0) * x2 - (a1 / a0) * y1 - (a2 / a0) * y2;
    x2 = x1; x1 = y[i]; y2 = y1; y1 = out; y[i] = out;
  }
  return y;
}
function lufs(x) {
  const y = kWeight(x), bs = SR / 10, blocks = [];
  for (let o = 0; o + bs <= y.length; o += bs) {
    let s = 0;
    for (let i = 0; i < bs; i++) s += y[o + i] * y[o + i];
    blocks.push(s / bs);
  }
  const ABS = Math.pow(10, (-70 + 0.691) / 10);
  const a = blocks.filter(m => m > ABS);
  if (!a.length) return null;
  const m1 = a.reduce((p, c) => p + c, 0) / a.length;
  const b = a.filter(m => m > m1 * 0.1);
  const arr = b.length ? b : a;
  return -0.691 + 10 * Math.log10(arr.reduce((p, c) => p + c, 0) / arr.length);
}
function stats(x) {
  let peak = 0, sum = 0, dc = 0, bad = 0;
  for (let i = 0; i < x.length; i++) {
    const v = x[i];
    if (!Number.isFinite(v)) bad++;
    peak = Math.max(peak, Math.abs(v)); sum += v * v; dc += v;
  }
  const rms = Math.sqrt(sum / x.length);
  // 過零率（kHz）
  let zc = 0;
  for (let i = 1; i < x.length; i++) if ((x[i - 1] < 0) !== (x[i] < 0)) zc++;
  // 諧波性與頻譜質心：取多個窗，回報最大值（避開停頓段）
  let bestHarm = 0, centroid = 0;
  for (const at of [1.0, 2.0, 3.0, 5.0, 6.0, 7.0]) {
    const w0 = Math.round(at * SR);
    if (w0 + 16384 >= x.length) continue;
    let h = 0;
    for (let lag = Math.floor(SR / 260); lag < Math.floor(SR / 60); lag += 2) {
      let r = 0, e0 = 0, e1 = 0;
      for (let i = 0; i < 9600; i++) { const a = x[w0 + i], b = x[w0 + i + lag]; r += a * b; e0 += a * a; e1 += b * b; }
      h = Math.max(h, r / Math.sqrt(e0 * e1 + 1e-12));
    }
    bestHarm = Math.max(bestHarm, h);
    const W = 4096, off = w0;
    let num = 0, den = 0;
    for (let k = 1; k < W / 2; k += 2) {
      let re = 0, im = 0;
      for (let i = 0; i < W; i++) {
        const w = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (W - 1));
        const p = 2 * Math.PI * k * i / W;
        re += x[off + i] * w * Math.cos(p); im -= x[off + i] * w * Math.sin(p);
      }
      const mag = Math.hypot(re, im), f = k * SR / W;
      if (f > 20000) break;
      num += mag * f; den += mag;
    }
    centroid = Math.max(centroid, Math.round(num / (den || 1)));
  }
  return {
    peak: +peak.toFixed(3), rmsDb: +(20 * Math.log10(rms + 1e-12)).toFixed(1),
    crestDb: +(20 * Math.log10((peak + 1e-12) / (rms + 1e-12))).toFixed(1),
    dc: +(dc / x.length).toExponential(1), bad, zcKHz: +(zc / (x.length / SR) / 1000).toFixed(2),
    harmonicity: +bestHarm.toFixed(2), centroidHz: centroid, lufs: +(lufs(x) || 0).toFixed(1)
  };
}
function wav(x, file) {
  const n = x.length, buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(SR, 24);
  buf.writeUInt32LE(SR * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(x[i] * 32767))), 44 + i * 2);
  fs.writeFileSync(file, buf);
}

const outDir = process.env.ALD_OUT || require('os').tmpdir();
for (const name of ['Speech', 'Music', 'Action']) {
  const x = make['gen' + name]();
  const st = stats(x);
  console.log(name.padEnd(7), JSON.stringify(st));
  wav(x, path.join(outDir, name.toLowerCase() + '.wav'));
}
console.log('wav →', outDir);
