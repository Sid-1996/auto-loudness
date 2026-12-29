#!/usr/bin/env node
/* Auto Loudness v3.1 — 純邏輯測試腳本（零外部相依，用 Node 內建 assert）
   執行：node tests/core.test.js
   覆蓋三塊核心：
     一、響度計算（gatedLufs / histLufs / 增益公式）
     二、學習權重與限幅（normalizeDelta / applyLearn / streakFactor）
     三、目標響度推算（resolveTarget）
   另外附帶：場景多訊號判斷與防抖動、增益漸變數學 */
'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const Core = require(path.join(__dirname, '..', 'core.js'));

const {
  db2lin, lin2db, msToLufs, gatedLufs, medianLufs, histLufs, histMedianLufs, SCENES,
  normalizeDelta, streakFactor, applyLearn, biasUpdate, offsetsFor, resolveTarget, baselineSample, freezeBaseline,
  targetGain, calGain, sceneScores, argmax, pickScene, rampStep, gainTau, REL, DEFAULT_BASE,
  LEARN_IMPLICIT_STEP, guardRecover,
  biasConfidence, switchReasonText, compareVersions, isNewerVersion, pageKey, isWatchUrl, migrateModel
} = Core;

let pass = 0, fail = 0;
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;
const msOf = L => Math.pow(10, (L + 0.691) / 10);

function group(name) { console.log('\n' + name); }
function test(name, fn) {
  try { fn(); pass++; console.log('  [OK] ' + name); }
  catch (e) { fail++; console.log('  [FAIL] ' + name + '\n      ' + (e && e.message ? e.message : e)); }
}

/* ───────────── 一、響度計算 ───────────── */
group('一、響度計算');

test('msToLufs：均方 1 對應 -0.691 LUFS', () => {
  assert.ok(near(msToLufs(1), -0.691));
  assert.ok(near(msToLufs(0.1), -10.691));
  assert.ok(near(msToLufs(0), -120.691)); // 下限保護
});

test('gatedLufs：沒有任何區塊時回傳 null', () => {
  assert.equal(gatedLufs([]), null);
});

test('gatedLufs：全部低於絕對門檻時回傳 null', () => {
  assert.equal(gatedLufs([1e-9, 1e-9, 1e-9]), null);
});

test('gatedLufs：穩定區塊得到平均值的 LUFS', () => {
  const r = gatedLufs([0.01, 0.01, 0.01]);
  assert.ok(near(r, -20.691, 1e-3), 'got ' + r);
});

test('gatedLufs：相對門檻把停頓區塊排除', () => {
  // 兩個很小的區塊加兩個大區塊，小區塊低於平均值 10 dB，應該被門檻濾掉
  const r = gatedLufs([0.0001, 0.0001, 0.1, 0.1]);
  assert.ok(near(r, -10.691, 1e-3), 'got ' + r);
});

test('gatedLufs：tail 只計最後 N 個區塊，且與先 slice 再算完全相同', () => {
  const blocks = [0.1, 0.1, 0.0001, 0.01, 0.01, 0.01];
  assert.ok(near(gatedLufs(blocks, 3), gatedLufs(blocks.slice(-3)), 1e-9));
  assert.equal(gatedLufs(blocks, 0), gatedLufs(blocks));   // 0／省略＝全部
  assert.equal(gatedLufs([0.01], 5), gatedLufs([0.01]));   // tail 超過長度也不出錯
});

test('medianLufs：沒有有效區塊時回傳 null', () => {
  assert.equal(medianLufs([]), null);
  assert.equal(medianLufs([0, 1e-9, msOf(-52)]), null); // 低於 -50 LUFS 不算「有聲音」
});

test('medianLufs：正常內容得到區塊中位數（停頓不影響）', () => {
  const blocks = [0, 0, ...Array(10).fill(msOf(-20)), ...Array(10).fill(msOf(-18))];
  assert.ok(near(medianLufs(blocks), -19, 0.05), 'got ' + medianLufs(blocks)); // 偶數取中間兩個的 dB 平均
  assert.ok(near(medianLufs([msOf(-20), msOf(-20)]), -20, 1e-9));
});

test('medianLufs：短促大聲片段不會主導結果（抗片頭爆音）', () => {
  // 3 秒校準窗：0.5 秒 -8 dB 音效 + 2.5 秒 -24 dB 正片
  const blocks = [...Array(5).fill(msOf(-8)), ...Array(25).fill(msOf(-24))];
  const med = medianLufs(blocks);
  assert.ok(near(med, -24, 0.05), 'median got ' + med);
  assert.ok(gatedLufs(blocks) > med + 5, 'gatedLufs 會被大聲區塊拉高：' + gatedLufs(blocks));
});

test('medianLufs：tail 只計最後 N 個區塊，且與先 slice 再算完全相同', () => {
  const blocks = [msOf(-8), msOf(-10), msOf(-24), msOf(-24), msOf(-24)];
  assert.ok(near(medianLufs(blocks, 3), medianLufs(blocks.slice(-3)), 1e-9));
  assert.equal(medianLufs(blocks, 0), medianLufs(blocks));
  assert.equal(medianLufs([msOf(-20)], 5), medianLufs([msOf(-20)]));
});

test('histLufs：不到 30 秒不算數', () => {
  const h = new Uint32Array(140);
  h[100] = 299;
  assert.equal(histLufs(h, 299), null);
});

test('histLufs：直方圖量得到接近真實的響度', () => {
  const h = new Uint32Array(140);
  h[100] = 600;                       // -20 LUFS 所在的那一格（0.5 dB 一格）
  const r = histLufs(h, 600);
  assert.ok(Math.abs(r - (-20)) < 0.6, 'got ' + r);
});

test('histMedianLufs：不到 30 秒（histN < 300）回傳 null', () => {
  const h = new Uint32Array(140);
  h[108] = 299;
  assert.equal(histMedianLufs(h, 299), null);
  assert.equal(histMedianLufs(null, 300), null);
});

test('histMedianLufs：3 秒 -6 LUFS + 27 秒 -16 LUFS 取中位數約 -16 LUFS', () => {
  const h = new Uint32Array(140);
  const binOf = L => Math.min(139, Math.max(0, Math.floor((L + 70) / 0.5)));
  h[binOf(-6)] = 30;                    // 3 秒大聲片頭
  h[binOf(-16)] = 270;                  // 27 秒正常正片
  const r = histMedianLufs(h, 300);
  assert.ok(Math.abs(r - (-16)) <= 0.5, 'got ' + r);
});

test('histMedianLufs：忽略 -50 LUFS 以下的格', () => {
  const h = new Uint32Array(140);
  const binOf = L => Math.min(139, Math.max(0, Math.floor((L + 70) / 0.5)));
  h[binOf(-60)] = 300;                  // 靜音／極小聲不列入中位數
  h[binOf(-16)] = 150;
  const r = histMedianLufs(h, 450);
  assert.ok(Math.abs(r - (-16)) <= 0.5, 'got ' + r);
});

test('histLufs：整段功率平均仍會被大聲片頭拉高（對照 histMedianLufs）', () => {
  const h = new Uint32Array(140);
  const binOf = L => Math.min(139, Math.max(0, Math.floor((L + 70) / 0.5)));
  h[binOf(-6)] = 30;
  h[binOf(-16)] = 270;
  assert.ok(histLufs(h, 300) > histMedianLufs(h, 300) + 1.5, 'gated average should be pulled up');
});

test('db2lin 與 lin2db 往返一致（分貝與線性平方互轉）', () => {
  assert.ok(near(lin2db(db2lin(-6.02)), -6.02, 1e-9));
  assert.ok(near(lin2db(db2lin(0)), 0, 1e-9));
  assert.ok(near(lin2db(db2lin(12)), 12, 1e-9));
});

test('targetGain：把內容音量搬到目標，並扣掉網站音量', () => {
  const S = SCENES.speech;
  assert.ok(near(targetGain(-16, -20, S, 0), 4));        // 內容比目標安靜 4 dB
  assert.ok(near(targetGain(-16, -20, S, -6), 10));      // 網站音量小一截，要加回最大增益
  assert.ok(near(targetGain(-16, -40, S, 0), 12));       // 增益上限 +12
  assert.ok(near(targetGain(-16, 0, S, 0), -15));        // 衰減下限 -15
});

test('calGain：校準上限只限制內容增益，網站小音量補償全額保留', () => {
  const S = SCENES.speech;
  assert.ok(near(calGain(-16, -20, S, 0, 6), 4));        // 內容只要 +4，未觸及上限
  assert.ok(near(calGain(-16, -28, S, 0, 6), 6));        // 內容本該 +12，校準期只給 +6
  assert.ok(near(calGain(-16, -28, S, -6, 6), 12));      // 網站音量 -6 dB：+6 再加回 +6
  assert.ok(near(calGain(-16, -28, S, -14, 6), 20));     // v=0.2：+6 再加回 +14（舊版會被壓成 +6）
  assert.ok(near(calGain(-16, 0, S, 0, 6), -15));        // 衰減下限不受上限影響
  assert.ok(near(calGain(-16, -20, S, -6, 99), targetGain(-16, -20, S, -6))); // 上限夠大時與 targetGain 相同
});

/* ───────────── 二、學習權重與限幅 ───────────── */
group('二、學習權重與限幅');

test('normalizeDelta：常見的調整原樣學取', () => {
  assert.equal(normalizeDelta(2).d, 2);
  assert.equal(normalizeDelta(-2).d, -2);
});

test('normalizeDelta：超過 8 dB 只學六成', () => {
  const r = normalizeDelta(9);
  assert.ok(r.big);
  assert.ok(near(r.d, 5.4));
});

test('normalizeDelta：單次拉開 10 dB 以上只學一半的一半', () => {
  const r = normalizeDelta(11);
  assert.ok(r.huge);
  assert.ok(near(r.d, 5.5));
});

test('normalizeDelta：單次調整被限在正負 12 dB', () => {
  const r = normalizeDelta(30);
  assert.ok(r.clipped);
  assert.ok(Math.abs(r.d) <= 12);
});

test('normalizeDelta：沒有調整（0 dB）不學', () => {
  assert.equal(normalizeDelta(0).d, 0);
});

test('streakFactor：同方向連續調整會加快速度', () => {
  assert.equal(streakFactor(0), 1);
  assert.equal(streakFactor(1), 1);
  assert.equal(streakFactor(2), 1.25);
  assert.equal(streakFactor(3), 1.5);
  assert.equal(streakFactor(99), 1.5);
});

test('applyLearn：一次調整分攤到 5 個層級', () => {
  const m = {};
  const r = applyLearn(m, { scene: 'speech', host: 'example.com', period: 'day', deltaDb: 2 });
  assert.ok(near(r.d, 2));
  assert.ok(near(m.g, 0.6), 'g=' + m.g);
  assert.ok(near(m.s.speech, 0.3), 's=' + m.s.speech);
  assert.ok(near(m.p.day, 0.2), 'p=' + m.p.day);
  assert.ok(near(m.h['example.com'], 0.4), 'h=' + m.h['example.com']);
  assert.ok(near(m.hs['example.com|speech'], 0.5), 'hs=' + m.hs['example.com|speech']);
  assert.equal(m.n, 1);
  // 基準還沒建立（v=null）時只記「等待凍結」，不可提前 frozen
  assert.equal(m.base['example.com'].v, null);
  assert.notEqual(m.base['example.com'].frozen, true);
  assert.equal(m.base['example.com'].pendingFreeze, true);
});

test('applyLearn：各層級限在正負 10 dB', () => {
  const m = {};
  for (let i = 0; i < 20; i++) applyLearn(m, { scene: 'music', host: 'a.com', period: 'day', deltaDb: 12 });
  assert.ok(m.g <= 10 && m.g >= -10, 'g=' + m.g);
  assert.ok(m.h['a.com'] <= 10, 'h=' + m.h['a.com']);
  assert.ok(m.hs['a.com|music'] <= 10);
  assert.equal(m.n, 20);
});

test('applyLearn：連續調整會加速收斂', () => {
  const m = {};
  const a = applyLearn(m, { scene: 'speech', host: 'b.com', period: 'day', deltaDb: 2, streak: 0 });
  const b = applyLearn(m, { scene: 'speech', host: 'b.com', period: 'day', deltaDb: 2, streak: 2 });
  assert.ok(b.d > a.d, 'streak should learn more: ' + a.d + ' vs ' + b.d);
  assert.ok(near(b.d, 2.5));
});

test('applyLearn：反向調整也會抵達各層級的上限', () => {
  const m = {};
  for (let i = 0; i < 20; i++) applyLearn(m, { scene: 'speech', host: 'c.com', period: 'day', deltaDb: -12 });
  assert.ok(m.g >= -10 && m.s.speech >= -10 && m.h['c.com'] >= -10);
});

test('applyLearn：0 dB 不加計次數', () => {
  const m = {};
  applyLearn(m, { scene: 'speech', host: 'd.com', period: 'day', deltaDb: 0 });
  assert.equal(m.n, undefined);
});

test('LEARN_IMPLICIT_STEP：隱式學習步長為 0.5，任何幅度都恰好是完整學習的一半', () => {
  assert.equal(LEARN_IMPLICIT_STEP, 0.5);
  for (const deltaDb of [3, 6, 10, 14, 16]) {
    const fullM = {}, impM = {};
    const full = applyLearn(fullM, { scene: 'speech', host: 'e.com', period: 'day', deltaDb, streak: 0 });
    const imp = applyLearn(impM, { scene: 'speech', host: 'e.com', period: 'day', deltaDb, streak: 0, step: LEARN_IMPLICIT_STEP });
    const fullO = offsetsFor(fullM, { scene: 'speech', host: 'e.com', period: 'day' });
    const impO = offsetsFor(impM, { scene: 'speech', host: 'e.com', period: 'day' });
    assert.ok(near(imp.d, full.d * 0.5, 1e-9), `delta ${deltaDb}: d=${imp.d} vs full=${full.d}`);
    assert.ok(near(impO.total, fullO.total * 0.5, 1e-9), `delta ${deltaDb}: total=${impO.total} vs full=${fullO.total}`);
  }
  // 6 dB 未超過 8 dB 的縮減門檻，完整學習是 6 dB，隱式乘 0.5 → 3 dB
  const m = {};
  applyLearn(m, { scene: 'speech', host: 'e.com', period: 'day', deltaDb: 6, streak: 0, step: LEARN_IMPLICIT_STEP });
  assert.ok(near(offsetsFor(m, { scene: 'speech', host: 'e.com', period: 'day' }).total, 3, 1e-9));
});

test('biasUpdate：使用 EMA 並限在正負 8 dB', () => {
  assert.ok(near(biasUpdate(null, 4), 2));            // 第一次只算一半
  assert.ok(near(biasUpdate(2, 4), 2.6));             // 0.7 乘 2 加 0.3 乘 4
  assert.ok(biasUpdate(0, 100) <= 8);
  assert.ok(biasUpdate(0, -100) >= -8);
});

/* ───────────── 三、目標響度推算 ───────────── */
group('三、目標響度推算');

test('resolveTarget：自動模式使用預設基準', () => {
  const r = resolveTarget({ model: {}, settings: {}, scene: 'speech', host: 'x.com', period: 'day' });
  assert.equal(r.base, DEFAULT_BASE);
  assert.ok(near(r.value, -16));
  assert.equal(r.manual, false);
});

test('resolveTarget：有習慣基準就用觀察到的數值', () => {
  const model = { base: { 'x.com': { v: -20, xs: [1, 2, 3] } } };
  const r = resolveTarget({ model, settings: {}, scene: 'speech', host: 'x.com', period: 'day' });
  assert.ok(near(r.base, -20));
  assert.ok(near(r.value, -20));
});

test('resolveTarget：手動模式使用使用者設定的基準與場景修正', () => {
  const settings = { target: { mode: 'manual', base: -22, rel: { music: 2 } } };
  const m = resolveTarget({ model: { base: { 'x.com': { v: -10 } } }, settings, scene: 'music', host: 'x.com', period: 'day' });
  assert.equal(m.manual, true);
  assert.ok(near(m.value, -20), 'got ' + m.value);
  const s = resolveTarget({ model: { base: { 'x.com': { v: -10 } } }, settings, scene: 'speech', host: 'x.com', period: 'day' });
  assert.ok(near(s.value, -22), 'got ' + s.value);
});

test('resolveTarget：場景修正與學到的偏移都算入', () => {
  const model = { g: 1, s: { speech: 2 }, p: { day: 0.5 }, h: { 'x.com': 1 }, hs: { 'x.com|speech': 0.5 } };
  const r = resolveTarget({ model, settings: {}, scene: 'speech', host: 'x.com', period: 'day' });
  assert.ok(near(r.offsets.total, 5), 'total=' + r.offsets.total);
  assert.ok(near(r.value, -16 + 5));
  assert.ok(near(REL.music, 1) && near(REL.action, -2));
});

test('resolveTarget：關閉學習時偏移全部不算', () => {
  const model = { g: 5, s: { speech: 5 } };
  const r = resolveTarget({ model, settings: { learn: false }, scene: 'speech', host: 'x.com', period: 'day' });
  assert.equal(r.offsets.total, 0);
  assert.ok(near(r.value, -16));
});

test('resolveTarget：終端限制在 -30 到 -8 LUFS', () => {
  const low = resolveTarget({ model: {}, settings: { target: { mode: 'manual', base: -40 } }, scene: 'speech', host: 'x.com', period: 'day' });
  assert.ok(near(low.value, -30));
  const high = resolveTarget({ model: {}, settings: { target: { mode: 'manual', base: -3 } }, scene: 'speech', host: 'x.com', period: 'day' });
  assert.ok(near(high.value, -8));
});

test('offsetsFor：各層的偏移分開可計算', () => {
  const o = offsetsFor({ g: 1, s: { music: 2 }, p: { night: 3 }, h: { 'z.com': 4 }, hs: { 'z.com|music': 5 } },
    { scene: 'music', host: 'z.com', period: 'night' });
  assert.ok(near(o.total, 15));
  assert.ok(near(o.hs, 5));
});

/* ───────────── 四、場景多訊號判斷與防抖動 ───────────── */
group('四、場景多訊號判斷與防抖動');

test('sceneScores：依網域判斷（音樂站台）', () => {
  const { scores } = sceneScores({ meta: { host: 'music.youtube.com', title: 'x', channel: '', keywords: '', path: '' } });
  assert.ok(scores.music > scores.speech);
});

test('sceneScores：依標題文字判斷（中文與簡體）', () => {
  const { scores } = sceneScores({ meta: { host: '', title: '美好的乐团 MV 完整版', channel: '', keywords: '', path: '' } });
  assert.ok(scores.music > scores.speech, JSON.stringify(scores));
});

test('sceneScores：依路徑與時長判斷短影音', () => {
  const { scores } = sceneScores({ meta: { host: 'www.bilibili.com', path: '/video/BV1xx', title: '', channel: '', keywords: '' }, duration: 30 });
  assert.ok(scores.short > scores.speech, JSON.stringify(scores));
});

test('sceneScores：使用者在彈窗固定的場景有最高權重', () => {
  const { scores } = sceneScores({ meta: { host: 'x.com', title: 'podcast', channel: '', keywords: '', path: '' }, forced: 'action' });
  assert.ok(scores.action >= 100);
  assert.equal(argmax(scores), 'action');
});

test('pickScene：目前最強的時候不換', () => {
  const r = pickScene({ speech: 3, music: 1, action: 0, short: 0 }, { scene: 'speech', now: 1000 });
  assert.equal(r.changed, false);
  assert.equal(r.reason, 'stable');
});

test('pickScene：分差不夠就不換（防止抖動）', () => {
  const r = pickScene({ speech: 1.0, music: 1.5, action: 0, short: 0 }, { scene: 'speech', now: 1000 });
  assert.equal(r.changed, false);
  assert.equal(r.reason, 'weak');
});

test('pickScene：需要連續兩次評估都勝出才換', () => {
  const sc = { speech: 1, music: 3, action: 0, short: 0 };
  const a = pickScene(sc, { scene: 'speech', now: 1000, lastSwitchAt: -1e9 });
  assert.equal(a.changed, false);
  assert.equal(a.reason, 'confirm');
  const b = pickScene(sc, { scene: 'speech', now: 6000, pending: a.pending, wins: a.wins, lastSwitchAt: -1e9 });
  assert.equal(b.changed, true);
  assert.equal(b.scene, 'music');
});

test('pickScene：兩次切換至少隔 15 秒', () => {
  const sc = { speech: 1, music: 3, action: 0, short: 0 };
  const r = pickScene(sc, { scene: 'speech', now: 10000, lastSwitchAt: 9000, pending: 'music', wins: 1 });
  assert.equal(r.changed, false);
  assert.equal(r.reason, 'cooldown');
});

test('pickScene：剛換過的場景要求更明顯的證據才會被換掉', () => {
  const sc = { speech: 1.0, music: 2.0, action: 0, short: 0 }; // 分差 1.0 小於 1.2
  const r = pickScene(sc, { scene: 'speech', now: 20000, lastSwitchAt: 10000, pending: 'music', wins: 1 });
  assert.equal(r.changed, false);
  assert.equal(r.reason, 'weak');
});

test('pickScene：force 只略過連續兩次的確認', () => {
  const sc = { speech: 1, music: 3, action: 0, short: 0 };
  const r = pickScene(sc, { scene: 'speech', now: 1000, lastSwitchAt: -1e9, force: true });
  assert.equal(r.changed, true);
  assert.equal(r.scene, 'music');
});

/* ───────────── 五、增益漸變數學 ───────────── */
group('五、增益漸變數學');

test('rampStep：以時間常數向目標逼近', () => {
  const r = rampStep(0, 10, 0.5, 1);
  assert.ok(near(r, 10 * (1 - Math.exp(-0.5)), 1e-9), 'got ' + r);
  assert.ok(r > 0 && r < 10);
});

test('rampStep：時間常數越大走得越慢', () => {
  assert.ok(rampStep(0, 10, 0.2, 2) < rampStep(0, 10, 0.2, 0.5));
});

test('rampStep：沒有時間就不移動', () => {
  assert.equal(rampStep(3, 10, 0, 1), 3);
  assert.equal(rampStep(3, 10, 0.1, 0), 3);
});

test('gainTau：降增益快、升增益慢', () => {
  assert.equal(gainTau('speech', -1), SCENES.speech.tauDown);
  assert.equal(gainTau('speech', 1), SCENES.speech.tauUp);
  assert.ok(gainTau('speech', -1) < gainTau('speech', 1));
});

test('guardRecover：距離上次觸發未滿 8 秒不回補', () => {
  assert.equal(guardRecover(-5.2, { idleMs: 0, drift: 0, dtSec: 1 }), -5.2);
  assert.equal(guardRecover(-5.2, { idleMs: 7999, drift: 0, dtSec: 1 }), -5.2);
  assert.ok(guardRecover(-5.2, { idleMs: 8000, drift: 0, dtSec: 1 }) > -5.2);
});

test('guardRecover：內容仍大聲（drift > 4.5）時不回補', () => {
  assert.equal(guardRecover(-5.2, { idleMs: 20000, drift: 4.6, dtSec: 1 }), -5.2);
  assert.equal(guardRecover(-5.2, { idleMs: 20000, drift: 4.5, dtSec: 0.2 }) > -5.2, true); // 門檻本身可回補
});

test('guardRecover：回補結果永遠 <= 0', () => {
  assert.equal(guardRecover(0, { idleMs: 20000, drift: 0, dtSec: 1 }), 0);
  assert.equal(guardRecover(1, { idleMs: 20000, drift: 0, dtSec: 1 }), 1); // 正數不是護欄狀態，原值回傳
  let off = -0.3;
  for (let i = 0; i < 100; i++) { off = guardRecover(off, { idleMs: 20000, drift: 0, dtSec: 0.5 }); assert.ok(off <= 0); }
  assert.equal(off, 0);
});

test('guardRecover：從 -5.2 起 drift 回到 0 後約 6 秒內回到 0 且不震盪', () => {
  let off = -5.2, prev = off;
  for (let i = 0; i < 40; i++) { // 40 × 0.15 秒 = 6 秒
    off = guardRecover(off, { idleMs: 8000 + i * 150, drift: 0, dtSec: 0.15 });
    assert.ok(off >= prev, '應單調往 0 前進'); // 不回退、不震盪
    assert.ok(prev - off <= 1.0 * 0.15 + 1e-9, '每秒最多回補 1 dB');
    prev = off;
  }
  assert.equal(off, 0);
});

/* ───────────── 六、介面用的透明欄位 ───────────── */
group('六、介面用的透明欄位');

test('biasConfidence：沒有樣本時不可信', () => {
  assert.equal(biasConfidence(0, 0), 0);
  assert.equal(biasConfidence(undefined, 2), 0);
});

test('biasConfidence：樣本越多越可信，6 支以上視為可靠', () => {
  assert.equal(biasConfidence(3, 0), 0.5);
  assert.equal(biasConfidence(6, 0), 1);
  assert.equal(biasConfidence(30, 0), 1);   // 上限就是 1
});

test('biasConfidence：偏差值很大時要打折（可能是誤判）', () => {
  assert.equal(biasConfidence(6, 8), 0.5);
  assert.equal(biasConfidence(6, -8), 0.5);
  assert.equal(biasConfidence(6, 4), 0.75);
});

test('switchReasonText：已知原因有中文說明，未知原因回空字串', () => {
  assert.ok(switchReasonText('switch').length > 0);
  assert.ok(switchReasonText('confirm').length > 0);
  assert.ok(switchReasonText('forced').length > 0);
  assert.equal(switchReasonText('who-knows'), '');
  assert.equal(switchReasonText(undefined), '');
});

/* ───────────── 七、版本比較（更新通知） ───────────── */
group('七、版本比較（更新通知）');

test('compareVersions：相同版本相等（含 v 前綴與缺段）', () => {
  assert.equal(compareVersions('3.2.0', '3.2.0'), 0);
  assert.equal(compareVersions('v3.2.0', '3.2.0'), 0);
  assert.equal(compareVersions('3.2', '3.2.0'), 0);
  assert.equal(compareVersions('3.2.0+build.5', '3.2.0'), 0);
});

test('compareVersions：數字逐段比較，不是字串比較', () => {
  assert.equal(compareVersions('3.10.0', '3.9.9'), 1);
  assert.equal(compareVersions('3.9.9', '3.10.0'), -1);
  assert.equal(compareVersions('4.0.0', '3.99.99'), 1);
});

test('compareVersions：預發布版比同號正式版小', () => {
  assert.equal(compareVersions('3.2.0-beta.1', '3.2.0'), -1);
  assert.equal(compareVersions('3.2.0', '3.2.0-beta.1'), 1);
  assert.equal(compareVersions('3.2.0-beta.2', '3.2.0-beta.1'), 1);
  assert.equal(compareVersions('3.2.0-rc.1', '3.2.0-beta.9'), 1);
});

test('compareVersions：怪異或缺漏的版本視為 0，不會丟例外', () => {
  assert.equal(compareVersions('', '0.0.0'), 0);
  assert.equal(compareVersions(null, '3.2.0'), -1);
  assert.equal(compareVersions('x.y.z', '0'), 0);
});

test('isNewerVersion：Release 比安裝的版本新才提醒', () => {
  assert.equal(isNewerVersion('v3.3.0', '3.2.0'), true);
  assert.equal(isNewerVersion('3.2.0', '3.2.0'), false);
  assert.equal(isNewerVersion('3.1.9', '3.2.0'), false);
  assert.equal(isNewerVersion('3.2.0', 'v3.2.0'), false);
});

/* ───────────── 輸出裝置（喇叭／耳機） ───────────── */
group('輸出裝置：耳機／喇叭分開記住');

const { DEVICE_KEYS, deviceOf, targetForDevice, settingsForDevice,
        modelForDevice, seedDeviceModel, deviceModelRef, resolveTargetForDevice } = Core;

test('deviceOf：未設定或未知值都回到 default', () => {
  assert.equal(deviceOf({}), 'default');
  assert.equal(deviceOf({ device: {} }), 'default');
  assert.equal(deviceOf({ device: { cur: 'bogus' } }), 'default');
  assert.equal(deviceOf({ device: { cur: 'speaker' } }), 'speaker');
  assert.equal(deviceOf({ device: { cur: 'headphone' } }), 'headphone');
  assert.deepEqual(DEVICE_KEYS, ['default', 'speaker', 'headphone']);
});

test('targetForDevice：沒設過裝置目標時沿用共用 target', () => {
  const settings = { target: { mode: 'manual', base: -20 } };
  assert.equal(targetForDevice(settings, 'default'), settings.target);
  assert.equal(targetForDevice(settings, 'headphone'), settings.target);
  assert.deepEqual(targetForDevice({}, 'headphone'), {});
});

test('targetForDevice：裝置自己的目標優先（音量測試可各存各的）', () => {
  const settings = {
    target: { mode: 'manual', base: -20 },
    device: { cur: 'headphone', targets: { headphone: { mode: 'manual', base: -24, rel: { music: 1 } } } }
  };
  const r = resolveTargetForDevice({ model: {}, settings, scene: 'music', host: 'x.com', period: 'day' });
  assert.equal(r.manual, true);
  assert.ok(near(r.value, -23));
  const s = resolveTargetForDevice({ model: {}, settings, scene: 'speech', host: 'x.com', period: 'day', device: 'speaker' });
  assert.ok(near(s.value, -20));
});

test('modelForDevice：沒有裝置資料時就是共用資料；有就覆蓋學習欄位、保留 bias/vm', () => {
  const model = { g: 1, s: { speech: 2 }, h: { 'x.com': 1 }, bias: { 'x.com': -0.5 }, vm: { k: { c: -20, d: 100 } },
                  dev: { headphone: { g: -3, s: { speech: -1 }, p: {}, h: {}, hs: {}, n: 4, base: {} } } };
  assert.equal(modelForDevice(model, 'default'), model);
  assert.equal(modelForDevice(model, 'speaker'), model);
  const h = modelForDevice(model, 'headphone');
  assert.equal(h.g, -3);
  assert.equal(h.s.speech, -1);
  assert.equal(h.n, 4);
  assert.equal(h.bias['x.com'], -0.5);
  assert.equal(h.vm.k.d, 100);
  // 不影響原本的 model
  assert.equal(model.g, 1);
});

test('deviceModelRef：第一次切到某裝置時從共用資料長出獨立副本', () => {
  const model = { g: 2, s: { speech: 1 }, p: { day: 0.5 }, h: { 'x.com': 1 }, hs: { 'x.com|speech': 0.5 }, n: 7,
                  base: { 'x.com': { xs: [-20, -19], v: -19, frozen: false } } };
  const d = deviceModelRef(model, 'headphone');
  assert.equal(d.g, 2);
  assert.equal(d.n, 7);
  assert.notEqual(d, model);
  assert.notEqual(d.s, model.s);
  assert.notEqual(d.base['x.com'], model.base['x.com']);
  assert.notEqual(d.base['x.com'].xs, model.base['x.com'].xs);
  // 第二層物件也是獨立副本（改 h 不影響共用）
  d.h['x.com'] = 9;
  assert.equal(model.h['x.com'], 1);
  // 取兩次拿到同一份
  assert.equal(deviceModelRef(model, 'headphone'), d);
});

test('deviceModelRef：未指定裝置時直接寫共用資料', () => {
  const model = {};
  assert.equal(deviceModelRef(model, 'default'), model);
  assert.equal(model.dev, undefined);
});

test('裝置間學習互相隔離：耳機調小聲不會改到喇叭與共用資料', () => {
  const model = {};
  const hp = deviceModelRef(model, 'headphone');
  applyLearn(hp, { scene: 'speech', host: 'x.com', period: 'day', deltaDb: -6 });
  const sp = deviceModelRef(model, 'speaker');
  assert.ok(hp.g < 0 && hp.h['x.com'] < 0);
  assert.equal(sp.g, 0);
  assert.equal(model.g, undefined);
  applyLearn(sp, { scene: 'speech', host: 'x.com', period: 'day', deltaDb: 6 });
  assert.ok(sp.g > 0);
  assert.ok(hp.g < 0);
  // 共用（default）仍不受兩者影響
  assert.equal(modelForDevice(model, 'default').g, undefined);
});

test('resolveTargetForDevice：同一支影片在耳機與喇叭得到不同目標', () => {
  const model = {
    g: 0, s: {}, p: {}, h: {}, hs: {}, base: { 'x.com': { v: -19 } },
    dev: {
      headphone: { g: -2, s: {}, p: {}, h: {}, hs: {}, base: { 'x.com': { v: -23 } } },
      speaker:   { g: 1,  s: {}, p: {}, h: {}, hs: {}, base: { 'x.com': { v: -17 } } }
    }
  };
  const settings = { device: { cur: 'headphone' } };
  const hp = resolveTargetForDevice({ model, settings, scene: 'speech', host: 'x.com', period: 'day' });
  assert.ok(near(hp.value, -25));
  const sp = resolveTargetForDevice({ model, settings: { device: { cur: 'speaker' } }, scene: 'speech', host: 'x.com', period: 'day' });
  assert.ok(near(sp.value, -16));
  const d = resolveTargetForDevice({ model, settings: {}, scene: 'speech', host: 'x.com', period: 'day' });
  assert.ok(near(d.value, -19));
});

test('settingsForDevice：不改變原 settings，只換 target', () => {
  const settings = { learn: true, target: { mode: 'auto' }, device: { cur: 'headphone', targets: { headphone: { mode: 'manual', base: -22 } } } };
  const v = settingsForDevice(settings, 'headphone');
  assert.equal(v.target.base, -22);
  assert.equal(v.learn, true);
  assert.equal(settings.target.base, undefined);
});

/* ───────────── 習慣基準：凍結生命週期（回歸測試） ───────────── */
group('習慣基準：凍結生命週期');

const baseEntry = m => m.base?.['x.com'];

test('尚未建立基準時，第一次有效偏好調整不會永久凍結', () => {
  const m = {};
  applyLearn(m, { scene: 'speech', host: 'x.com', period: 'day', deltaDb: 2 });
  const b = baseEntry(m);
  assert.ok(b, '應建立基準記錄');
  assert.equal(b.v, null);
  assert.notEqual(b.frozen, true, 'v=null 時不得 frozen=true');
  assert.equal(b.pendingFreeze, true);
});

test('已有有效基準時，調整後立即凍結且保留 v', () => {
  const m = { base: { 'x.com': { xs: [-20, -19, -18], v: -19, frozen: false } } };
  applyLearn(m, { scene: 'speech', host: 'x.com', period: 'day', deltaDb: 2 });
  const b = baseEntry(m);
  assert.equal(b.frozen, true);
  assert.equal(b.v, -19);
});

test('基準未建立前調整，後續樣本達到 3 筆仍能建立 v', () => {
  const m = {};
  applyLearn(m, { scene: 'speech', host: 'x.com', period: 'day', deltaDb: 2 });
  const b = baseEntry(m);
  baselineSample(b, -22);
  baselineSample(b, -20);
  assert.equal(b.v, null);
  assert.notEqual(b.frozen, true);
  baselineSample(b, -18);
  assert.ok(b.v != null, '第 3 筆應建立 v');
});

test('pending freeze：建立 v 的同一階段就凍結，不必再調整一次', () => {
  const m = {};
  applyLearn(m, { scene: 'speech', host: 'x.com', period: 'day', deltaDb: 2 });
  const b = baseEntry(m);
  for (const L of [-22, -20, -18]) baselineSample(b, L);
  assert.equal(b.xs.length, 3);
  assert.ok(near(b.v, -20));
  assert.equal(b.frozen, true);
  // 凍結後不再累積
  baselineSample(b, -5);
  assert.equal(b.xs.length, 3);
  assert.ok(near(b.v, -20));
});

test('沒有調整時自然累積到 6 筆才凍結', () => {
  const b = { xs: [], v: null, frozen: false };
  for (const L of [-22, -20, -18, -19, -21, -17]) baselineSample(b, L);
  assert.equal(b.xs.length, 6);
  assert.ok(b.v != null);
  assert.equal(b.frozen, true);
});

test('零值／無效調整不會觸發凍結', () => {
  for (const deltaDb of [0, NaN, undefined]) {
    const m = {};
    applyLearn(m, { scene: 'speech', host: 'x.com', period: 'day', deltaDb });
    assert.equal(baseEntry(m), undefined, 'deltaDb=' + String(deltaDb));
  }
});

test('耳機與喇叭的基準凍結互不影響', () => {
  const model = {};
  const hp = deviceModelRef(model, 'headphone');
  applyLearn(hp, { scene: 'speech', host: 'x.com', period: 'day', deltaDb: 2 });
  assert.equal(hp.base['x.com'].pendingFreeze, true);
  // 喇叭沒被調整過：累積到 3 筆建立 v 後不該被耳機的 pending 凍結
  const sp = deviceModelRef(model, 'speaker');
  const sb = (sp.base ||= {})['x.com'] ||= { xs: [], v: null, frozen: false };
  for (const L of [-22, -20, -18]) baselineSample(sb, L);
  assert.ok(sb.v != null);
  assert.notEqual(sb.frozen, true);
  // 耳機仍在等待、共用（default）也沒有被寫入
  assert.notEqual(hp.base['x.com'].frozen, true);
  assert.equal(model.base, undefined);
});

test('seedDeviceModel：pendingFreeze 會帶進裝置副本且互不共用', () => {
  const model = { base: { 'x.com': { xs: [-20], v: null, frozen: false, pendingFreeze: true } } };
  const hp = deviceModelRef(model, 'headphone');
  assert.equal(hp.base['x.com'].pendingFreeze, true);
  assert.notEqual(hp.base['x.com'], model.base['x.com']);
  hp.base['x.com'].pendingFreeze = false;
  assert.equal(model.base['x.com'].pendingFreeze, true);
});

test('舊資料 frozen=true, v=null：保留樣本、繼續觀察，建立 v 後凍結', () => {
  const b = { xs: [-22, -20], v: null, frozen: true };
  baselineSample(b, -18);
  assert.equal(b.xs.length, 3);
  assert.ok(near(b.v, -20));
  assert.equal(b.frozen, true, '建立 v 的同一階段就凍結');
  // 既有樣本沒有被清掉
  assert.deepEqual(b.xs, [-22, -20, -18]);
});

test('舊資料 frozen=true, v=null：再次調整也不會把 frozen 留著', () => {
  const m = { base: { 'x.com': { xs: [-22], v: null, frozen: true } } };
  applyLearn(m, { scene: 'speech', host: 'x.com', period: 'day', deltaDb: 2 });
  const b = baseEntry(m);
  assert.notEqual(b.frozen, true);
  assert.equal(b.pendingFreeze, true);
  assert.deepEqual(b.xs, [-22], '不可清除既有樣本');
});

/* ───────────── 習慣基準：pendingFreeze 收尾 ───────────── */
group('習慣基準：pendingFreeze 成功凍結後清除');

test('pending freeze 建立 v 並凍結後，pendingFreeze 不再為 true', () => {
  const m = {};
  applyLearn(m, { scene: 'speech', host: 'x.com', period: 'day', deltaDb: 2 });
  const b = baseEntry(m);
  assert.equal(b.pendingFreeze, true);
  for (const L of [-22, -20, -18]) baselineSample(b, L);
  assert.ok(near(b.v, -20));
  assert.equal(b.frozen, true);
  assert.equal(b.pendingFreeze, false, '成功凍結後應清除 pending 狀態');
});

test('freezeBaseline：已有有效 v 時立即凍結，不留 pending 狀態', () => {
  const m = { base: { 'x.com': { xs: [-20], v: -20, frozen: false, pendingFreeze: true } } };
  const b = freezeBaseline(m, 'x.com');
  assert.equal(b.frozen, true);
  assert.equal(b.pendingFreeze, false);
  // 沒有 pending 的更一般情況也一樣
  const m2 = { base: { 'x.com': { xs: [-20], v: -20, frozen: false } } };
  freezeBaseline(m2, 'x.com');
  assert.notEqual(m2.base['x.com'].pendingFreeze, true);
});

test('舊資料 frozen=true, v=null 修復成功後，pending 狀態正確清除', () => {
  const b = { xs: [-22, -20], v: null, frozen: true };
  baselineSample(b, -18);
  assert.ok(near(b.v, -20));
  assert.equal(b.frozen, true);
  assert.equal(b.pendingFreeze, false);
});

test('凍結後再次輸入樣本，不會增加 xs', () => {
  const b = { xs: [], v: null, frozen: false };
  baselineSample(b, -22); baselineSample(b, -20); baselineSample(b, -18);
  freezeBaseline({ base: { 'x.com': b } }, 'x.com'); // v 已建立 → 凍結
  const xs = [...b.xs];
  baselineSample(b, -5);
  baselineSample(b, -4);
  assert.deepEqual(b.xs, xs);
  assert.equal(b.xs.length, 3);
});

test('自然 6 筆凍結行為不變（且不殘留 pending）', () => {
  const b = { xs: [], v: null, frozen: false };
  for (const L of [-22, -20, -18, -19, -21, -17]) baselineSample(b, L);
  assert.equal(b.xs.length, 6);
  assert.ok(b.v != null);
  assert.equal(b.frozen, true);
  assert.notEqual(b.pendingFreeze, true);
});

test('舊資料 frozen=true、v 有值、pendingFreeze=true：只清除 pending，不動其他資料', () => {
  const xs = [-22, -20, -18];
  const b = { xs: [...xs], v: -20, frozen: true, pendingFreeze: true };
  baselineSample(b, -5);
  assert.equal(b.pendingFreeze, false);
  assert.equal(b.frozen, true);
  assert.equal(b.v, -20);
  assert.deepEqual(b.xs, xs, '不得新增樣本或改動 xs');
});

/* ───────────── 換片看門狗：網址鍵 ───────────── */
group('換片看門狗：網址鍵');

test('pageKey：忽略 hash 與追蹤參數，只留影片識別', () => {
  assert.equal(pageKey('https://www.bilibili.com/video/BV1x/?spm_id_from=333.788&vd_source=abc#reply'),
    '/video/BV1x/');
  assert.equal(pageKey('https://www.bilibili.com/video/BV1x/?p=2&t=30'), '/video/BV1x/?p=2');
  assert.equal(pageKey('https://www.youtube.com/watch?v=abc&list=PL1&t=42s&index=3'),
    '/watch?v=abc&list=PL1');
});

test('pageKey：同一支影片補參數不變，換影片才變', () => {
  assert.equal(pageKey('https://www.bilibili.com/video/BV1x/?spm_id_from=1'),
    pageKey('https://www.bilibili.com/video/BV1x/?vd_source=zzz'));
  assert.notEqual(pageKey('https://www.bilibili.com/video/BV1x/'), pageKey('https://www.bilibili.com/video/BV1y/'));
  assert.notEqual(pageKey('https://www.youtube.com/watch?v=abc'), pageKey('https://www.youtube.com/watch?v=def'));
  assert.notEqual(pageKey('/shorts/a'), pageKey('/shorts/b'));
});

test('pageKey：相對網址與怪異輸入不會丟例外', () => {
  assert.equal(pageKey('/video/BV1x/?spm_id_from=1'), '/video/BV1x/');
  assert.equal(pageKey(''), '/');
  assert.equal(typeof pageKey(null), 'string');
});

test('isWatchUrl：只認影片播放頁，首頁／搜尋／訊息不算', () => {
  assert.equal(isWatchUrl('https://www.bilibili.com/video/BV1x/?spm_id_from=1'), true);
  assert.equal(isWatchUrl('https://www.bilibili.com/bangumi/play/ep123'), true);
  assert.equal(isWatchUrl('https://www.youtube.com/watch?v=abc'), true);
  assert.equal(isWatchUrl('https://www.youtube.com/shorts/abc'), true);
  assert.equal(isWatchUrl('https://www.bilibili.com/'), false);
  assert.equal(isWatchUrl('https://search.bilibili.com/all?keyword=x'), false);
  assert.equal(isWatchUrl('https://www.youtube.com/results?search_query=x'), false);
  assert.equal(isWatchUrl('https://www.youtube.com/feed/history'), false);
  assert.equal(isWatchUrl(''), false);
  assert.equal(typeof isWatchUrl(null), 'boolean');
});

group('儲存遷移：model.v');

test('migrateModel：已是 v2 的資料不動，回傳 false', () => {
  const m = { v: 2, g: 1.5, base: { 'a.com': { xs: [1], v: -18, frozen: true } }, bias: { 'a.com': 1 }, vm: { k: { c: -16, d: 100 } } };
  assert.equal(migrateModel(m), false);
  assert.deepEqual(m.base, { 'a.com': { xs: [1], v: -18, frozen: true } });
  assert.deepEqual(m.bias, { 'a.com': 1 });
  assert.deepEqual(m.vm, { k: { c: -16, d: 100 } });
});

test('migrateModel：舊版清除頂層 base/bias/vm，保留偏移並設 v=2', () => {
  const m = { g: 2, s: { speech: 1 }, p: { day: 0.5 }, h: { 'a.com': 1 }, hs: { 'a.com|speech': 0.5 }, n: 7,
    base: { 'a.com': { xs: [1, 2], v: -18 } }, bias: { 'a.com': 2 }, vm: { k: { c: -16, d: 100 } } };
  assert.equal(migrateModel(m), true);
  assert.equal(m.v, 2);
  assert.equal('base' in m, false);
  assert.equal('bias' in m, false);
  assert.equal('vm' in m, false);
  assert.equal(m.g, 2);
  assert.deepEqual(m.s, { speech: 1 });
  assert.deepEqual(m.hs, { 'a.com|speech': 0.5 });
  assert.equal(m.n, 7);
});

test('migrateModel：一併清除 model.dev 各裝置殘留的舊量測資料', () => {
  const m = { g: 0, dev: {
    speaker: { g: 1, base: { 'a.com': { xs: [1], v: -17 } }, bias: { 'a.com': 1 }, vm: { k: { c: -15, d: 80 } }, n: 3 },
    headphone: { g: -1, s: { music: 0.5 } }
  } };
  assert.equal(migrateModel(m), true);
  assert.equal('base' in m.dev.speaker, false);
  assert.equal('bias' in m.dev.speaker, false);
  assert.equal('vm' in m.dev.speaker, false);
  assert.equal(m.dev.speaker.g, 1);
  assert.equal(m.dev.speaker.n, 3);
  assert.deepEqual(m.dev.headphone.s, { music: 0.5 });
});

test('migrateModel：缺 v 的空模型與異常輸入安全處理', () => {
  const empty = {};
  assert.equal(migrateModel(empty), true);
  assert.equal(empty.v, 2);
  assert.equal(migrateModel(null), false);
  assert.equal(migrateModel(undefined), false);
  const odd = { v: 1, dev: { broken: null, also: 5 } };
  assert.equal(migrateModel(odd), true);
  assert.equal(odd.v, 2);
});

/* ───────────── 結果 ───────────── */
console.log('\n' + (fail ? '[FAIL] ' : '[OK] ') + pass + ' 項通過，' + fail + ' 項失敗');
process.exitCode = fail ? 1 : 0;
