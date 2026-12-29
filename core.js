// Auto Loudness v3.4.2 — 純邏輯核心（不含任何瀏覽器 API）
// 這份檔案同時被兩個地方使用：
//   1) 內容腳本：依 manifest.json 的順序先載入 core.js，再載入 content.js（取用 globalThis.ALCore）
//   2) Node 測試：require('../core.js')（tests/core.test.js）
// 目的是讓「響度計算 / 學習權重 / 目標響度推算」有一份可驗證的實作，而不是埋在 IIFE 裡。
// 零外部相依、沒有建置步驟。
(function (root, factory) {
  const api = factory();
  const isNode = typeof module === 'object' && module.exports && typeof window === 'undefined';
  if (isNode) module.exports = api;   // Node（測試）
  else root.ALCore = api;             // 瀏覽器（內容腳本／service worker）
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* ───────────── 數學工具 ───────────── */
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const ramp = (x, a, b) => clamp((x - a) / (b - a), 0, 1);
  const db2lin = d => Math.pow(10, d / 20);
  const lin2db = x => 20 * Math.log10(Math.max(x, 1e-9));
  const msToLufs = ms => -0.691 + 10 * Math.log10(Math.max(ms, 1e-12));
  const ABS_GATE_MS = Math.pow(10, (-70 + 0.691) / 10); // BS.1770 絕對門檻 -70 LUFS
  const LIVE_GATE_MS = Math.pow(10, (-50 + 0.691) / 10); // 「這區塊有聲音」門檻 -50 LUFS（校準有效區塊）
  const meanOf = a => { let s = 0; for (const x of a) s += x; return a.length ? s / a.length : 0; };
  const median = a => {
    const s = [...a].sort((x, y) => x - y), n = s.length;
    if (!n) return 0;
    return n % 2 ? s[n >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2;
  };

  /* ───────────── 響度量測（BS.1770 風格） ───────────── */
  // 先去掉 -70 LUFS 以下，再去掉低於平均 10 dB 的區塊（排除停頓）
  // tail：只看最後 N 個區塊（內容腳本每 tick 都呼叫，避免 slice 產生垃圾）
  function gatedLufs(blocks, tail) {
    const start = tail ? Math.max(0, blocks.length - tail) : 0;
    let n = 0, sum = 0;
    for (let i = start; i < blocks.length; i++) { const m = blocks[i]; if (m > ABS_GATE_MS) { n++; sum += m; } }
    if (!n) return null;
    const gate = (sum / n) * 0.1;
    let n2 = 0, sum2 = 0;
    for (let i = start; i < blocks.length; i++) { const m = blocks[i]; if (m > ABS_GATE_MS && m > gate) { n2++; sum2 += m; } }
    return msToLufs(n2 ? sum2 / n2 : sum / n);
  }

  // 校準用的穩健估計：只看「有聲音」（>-50 LUFS）的區塊，取中位數（dB 域）。
  // 短促的片頭音效／爆音只占少數區塊時不會主導結果（gatedLufs 以平均值當相對門檻，
  // 會被大聲區塊拉高而把真正的正片排除）。正常語音／音樂下與 gatedLufs 幾乎一致。
  function medianLufs(blocks, tail) {
    const start = tail ? Math.max(0, blocks.length - tail) : 0;
    const d = [];
    for (let i = start; i < blocks.length; i++) { const m = blocks[i]; if (m > LIVE_GATE_MS) d.push(msToLufs(m)); }
    if (!d.length) return null;
    d.sort((x, y) => x - y);
    const n = d.length;
    return n % 2 ? d[n >> 1] : (d[n / 2 - 1] + d[n / 2]) / 2;
  }

  // 整支影片的被動量測：140 格直方圖（0.5 dB/格），至少 30 秒才算數
  function histLufs(hist, histN) {
    if (!hist || histN < 300) return null;
    const msOf = i => Math.pow(10, ((-70 + (i + 0.5) * 0.5) + 0.691) / 10);
    let sum = 0;
    for (let i = 0; i < 140; i++) sum += hist[i] * msOf(i);
    const gate = (sum / histN) * 0.1; // 相對門檻 -10 dB
    let s2 = 0, n2 = 0;
    for (let i = 0; i < 140; i++) if (msOf(i) > gate) { s2 += hist[i] * msOf(i); n2 += hist[i]; }
    return n2 ? msToLufs(s2 / n2) : null;
  }

  // 整支影片的被動量測直方圖中位數（T7）：只看 > -50 LUFS 的格，回傳中位數所在格的中心 LUFS。
  // 和功率平均不同，3 秒大聲片頭不會把 27 秒正常內容的估計拉高；至少 30 秒有效樣本（histN>=300）才算數。
  function histMedianLufs(hist, histN) {
    if (!hist || histN < 300) return null;
    let total = 0;
    const first = 40; // bin 40 中心 -49.75 LUFS（> -50）
    for (let i = first; i < 140; i++) total += hist[i] || 0;
    if (!total) return null;
    const half = total / 2;
    let acc = 0;
    for (let i = first; i < 140; i++) {
      acc += hist[i] || 0;
      if (acc >= half) return -70 + (i + 0.5) * 0.5;
    }
    return null;
  }

  /* ───────────── 場景定義 ─────────────
     o: 預設目標響度(LUFS)  tauDown/tauUp: 降/升增益的時間常數(秒)
     boost/cut: 最大增益/衰減(dB)  knee: 軟限幅起點(線性振幅) */
  const SCENES = {
    speech: { o: -16, tauDown: 0.6, tauUp: 3.0, boost: 12, cut: 15, knee: 0.5 },
    action: { o: -18, tauDown: 0.25, tauUp: 2.5, boost: 9, cut: 18, knee: 0.35 },
    music:  { o: -15, tauDown: 3.0, tauUp: 8.0, boost: 6, cut: 10, knee: 0.7 },
    short:  { o: -16, tauDown: 0.4, tauUp: 2.0, boost: 12, cut: 15, knee: 0.5 }
  };
  const SCENE_KEYS = Object.keys(SCENES);
  // 場景相對於「基準」的聽感修正（遊戲/動作瞬間感強，音樂較有包覆感）
  const REL = { speech: 0, action: -2, music: 1, short: 0 };
  const DEFAULT_BASE = -16;

  /* ───────────── 目標響度 ───────────── */
  const baseFor = (model, host) => (model?.base?.[host]?.v ?? DEFAULT_BASE);

  // 各層學到的偏移（把同一次調整分攤到 5 個層級）
  function offsetsFor(model, { scene, host, period }) {
    const m = model || {};
    const g = m.g || 0;
    const s = m.s?.[scene] || 0;
    const p = m.p?.[period] || 0;
    const h = m.h?.[host] || 0;
    const hs = m.hs?.[`${host}|${scene}`] || 0;
    return { g, s, p, h, hs, total: g + s + p + h + hs };
  }

  // 目標響度 = 這個網站的基準（依你的習慣推算）+ 場景修正 + 學到的偏移
  // 手動模式（音量測試頁指定）時，基準與場景修正都以使用者的設定為準
  function resolveTarget({ model = {}, settings = {}, scene, host, period }) {
    const t = settings.target || {};
    const manual = t.mode === 'manual' && Number.isFinite(t.base);
    const base = manual ? t.base : baseFor(model, host);
    const rel = manual ? (t.rel?.[scene] ?? REL[scene]) : (REL[scene] ?? 0);
    const offsets = settings.learn === false
      ? { g: 0, s: 0, p: 0, h: 0, hs: 0, total: 0 }
      : offsetsFor(model, { scene, host, period });
    const value = clamp(base + rel + offsets.total, -30, -8);
    return { value, manual, base, rel, offsets };
  }

  /* ───────────── 輸出裝置（喇叭／耳機） ─────────────
     為什麼不能「智慧判定」：Chrome 沒有麥克風權限時，enumerateDevices() 只會回一組空標籤的
     預設裝置（實測 Chrome 158），也沒有 selectAudioOutput()；瀏覽器不告訴網頁「現在預設輸出
     是哪一個」。能自動得知的只有「裝置有變動」（devicechange：插拔耳機、接上藍芽…），所以流程
     是：偵測到變動 → 一鍵確認是耳機還是喇叭 → 之後分開記住各自的目標與學習資料。
     純邏輯集中在這裡，content.js／popup.js／options.js／calibrate.js 共用，Node 測試可驗證。 */
  const DEVICES = {
    default:   { label: '未指定', note: '共用同一份目標與學習資料' },
    speaker:   { label: '喇叭',   note: '筆電喇叭、外接喇叭、電視' },
    headphone: { label: '耳機',   note: '有線耳機、藍芽耳機、耳罩式耳機' }
  };
  const DEVICE_KEYS = Object.keys(DEVICES);
  const deviceOf = settings => {
    const k = settings?.device?.cur;
    return k && DEVICES[k] ? k : 'default';
  };
  // 裝置專屬的目標設定（音量測試／進階設定寫入）；沒設過就沿用共用的 settings.target
  function targetForDevice(settings, device) {
    const t = device && device !== 'default' ? settings?.device?.targets?.[device] : null;
    return t || settings?.target || {};
  }
  // 給 resolveTarget 用的 settings 視圖：target 換成這個裝置專屬的
  const settingsForDevice = (settings, device) => ({ ...(settings || {}), target: targetForDevice(settings, device) });
  // 裝置專屬的學習資料視圖：有 model.dev[裝置] 就用它，否則沿用共用的頂層資料（相容舊版資料）
  function modelForDevice(model, device) {
    const m = model || {};
    const d = device && device !== 'default' ? m.dev?.[device] : null;
    return d ? { ...m, ...d } : m;
  }
  // 第一次切到某個裝置時，從目前的共用資料長出一份新的裝置資料（不共用物件，之後各學各的）
  function seedDeviceModel(m) {
    const base = {};
    for (const [k, b] of Object.entries(m.base || {})) {
      base[k] = { xs: [...(b?.xs || [])], v: b?.v ?? null, frozen: !!b?.frozen, pendingFreeze: !!b?.pendingFreeze };
    }
    return {
      g: m.g || 0, s: { ...(m.s || {}) }, p: { ...(m.p || {}) },
      h: { ...(m.h || {}) }, hs: { ...(m.hs || {}) }, n: m.n || 0, base
    };
  }
  // 取得可寫的裝置資料（不存在就建立）；未指定裝置時就是共用的那份
  function deviceModelRef(model, device) {
    const m = model || {};
    if (!device || device === 'default') return m;
    m.dev ||= {};
    if (!m.dev[device]) m.dev[device] = seedDeviceModel(m);
    return m.dev[device];
  }
  // 裝置版的 resolveTarget：目標、學習偏移、習慣基準都換成這個裝置自己的
  function resolveTargetForDevice({ model = {}, settings = {}, device, scene, host, period }) {
    const dev = device || deviceOf(settings);
    return resolveTarget({
      model: modelForDevice(model, dev),
      settings: settingsForDevice(settings, dev),
      scene, host, period
    });
  }

  // 目標增益：內容響度 C 要被搬到目標響度 O，並扣掉「使用者網站音量」的影響
  // vTerm = 20·log10(已認可的網站音量)，輸出因此是 O + 20·log10(v/vC)（音量鍵是相對調整）
  function targetGain(O, C, S, vTerm) {
    return clamp(O - C, -S.cut, S.boost) - vTerm;
  }

  // 校準期間的增益：上限（例如 CAL_BOOST_MAX）只限制「內容增益」（O − C），
  // 網站小音量的補償（−vTerm）要全額保留，否則低網站音量時會被誤當成猛加增益而壓掉。
  function calGain(O, C, S, vTerm, cap) {
    return Math.min(clamp(O - C, -S.cut, S.boost), cap) - vTerm;
  }

  /* ───────────── 學習 ───────────── */
  const LEARN_W = { g: 0.30, s: 0.15, p: 0.10, h: 0.20, hs: 0.25 }; // 一次調整分攤給 5 個層級
  // 隱式學習（網站音量鍵）的步長：使用者調音量主要是在補償「這支影片的校準誤差」，
  // 不是偏好改變，所以只把一半寫進目標。彈窗的明確表態（nudge）不受影響。
  const LEARN_IMPLICIT_STEP = 0.5;
  const LEARN_CLAMP = 10;   // 每層 ±10 dB
  const LEARN_MAX = 12;     // 單次最多 ±12 dB
  const LEARN_BIG = 8;      // 超過 8 dB：多半是臨時狀況
  const LEARN_HUGE = 10;    // 單次就拉開 10 dB 以上：更可能是隨手拖到極端的 outliers

  // 單次調整的正規化（邊界處理）
  function normalizeDelta(deltaDb) {
    const raw = Number(deltaDb) || 0;
    const clipped = Math.abs(raw) > LEARN_MAX;
    let d = clamp(raw, -LEARN_MAX, LEARN_MAX);
    const big = Math.abs(d) > LEARN_BIG;
    const huge = Math.abs(d) > LEARN_HUGE;
    if (huge) d *= 0.5;                             // 一次就拉開 10 dB 以上：只學一半的一半
    else if (big) d *= 0.6;                         // 超過 8 dB：只學六成
    return { d, raw, clipped, big, huge };
  }

  // 同方向連續調整：加速收斂（第 2、3、4 次連續調整多學一點）
  const streakFactor = streak => [1, 1, 1.25, 1.5][Math.min(Math.max(streak | 0, 0), 3)];

  // 一次調整同時分攤給 5 個層級：同情境立刻全額生效，其他情境也會部分受益
  // step 用於隱式調整（固定 0.5）：先正規化再乘步長，才會永遠是「完整學習」的一半
  function applyLearn(m, { scene, host, period, deltaDb, streak = 0, step = 1 }) {
    const norm = normalizeDelta(deltaDb);
    if (!norm.d) return { d: 0, factor: streakFactor(streak), big: norm.big, huge: norm.huge, clipped: norm.clipped };
    const factor = streakFactor(streak);
    const d = clamp(norm.d * factor * step, -LEARN_MAX, LEARN_MAX);
    m.g = clamp((m.g || 0) + d * LEARN_W.g, -LEARN_CLAMP, LEARN_CLAMP);
    m.s = m.s || {}; m.s[scene] = clamp((m.s[scene] || 0) + d * LEARN_W.s, -LEARN_CLAMP, LEARN_CLAMP);
    m.p = m.p || {}; m.p[period] = clamp((m.p[period] || 0) + d * LEARN_W.p, -LEARN_CLAMP, LEARN_CLAMP);
    m.h = m.h || {}; m.h[host] = clamp((m.h[host] || 0) + d * LEARN_W.h, -LEARN_CLAMP, LEARN_CLAMP);
    m.hs = m.hs || {};
    const key = `${host}|${scene}`;
    m.hs[key] = clamp((m.hs[key] || 0) + d * LEARN_W.hs, -LEARN_CLAMP, LEARN_CLAMP);
    m.n = (m.n || 0) + 1;
    freezeBaseline(m, host);
    return { d, factor, big: norm.big, huge: norm.huge, clipped: norm.clipped };
  }

  /* ───────────── 習慣基準 ─────────────
     生命週期：3 筆樣本建立 v（中位數）→ 6 筆自然凍結；使用者一旦做了有效偏好調整，
     就停止更新基準。但凍結只能發生在 v 建立之後：
       • v 已存在 → 立刻凍結。
       • v 尚未建立 → 只記 pendingFreeze，等 3 筆樣本算出 v 的同一階段再凍結。
     舊版可能留下 frozen=true 且 v=null（調整發生在基準建立前），視為 pendingFreeze，
     保留既有樣本、繼續觀察到能建立 v 為止，不讓資料永久卡死。 */
  function freezeBaseline(m, host) {
    m.base = m.base || {};
    const b = (m.base[host] ||= { xs: [], v: null, frozen: false });
    if (b.v == null) { b.frozen = false; b.pendingFreeze = true; }
    else { b.frozen = true; b.pendingFreeze = false; }
    return b;
  }

  // 累積一筆習慣基準樣本（內容響度 × 網站音量）。純函式：直接改傳入的 b 並回傳。
  function baselineSample(b, L) {
    // 已凍結且 v 有效：不再取樣；順便把舊資料可能殘留的 pending 正規化掉
    if (b.frozen && b.v != null) { b.pendingFreeze = false; return b; }
    if (b.frozen) { b.frozen = false; b.pendingFreeze = true; } // 舊資料修復：frozen=true, v=null
    b.xs = b.xs || [];
    b.xs.push(Math.round(L * 10) / 10);
    if (b.xs.length > 6) b.xs.shift();
    if (b.xs.length >= 3) b.v = clamp(median(b.xs), -28, -9);
    if (b.xs.length >= 6 || (b.pendingFreeze && b.v != null)) {
      b.frozen = true;
      b.pendingFreeze = false; // 已真的凍結：pending 狀態不再保留
    }
    return b;
  }

  // 片頭偏差：這支影片的整體響度 − 鎖定時的估計（EMA，下次校準先修正）
  function biasUpdate(prev, sample) {
    return clamp(prev == null ? sample * 0.5 : prev * 0.7 + sample * 0.3, -8, 8);
  }

  /* ───────────── 儲存遷移（model.v） ─────────────
     量測改為左右聲道功率相加（BS.1770）後，舊版量到的內容響度資料（base/bias/vm）作廢，
     偏好偏移（g/s/p/h/hs）保留。裝置資料 model.dev 是後來才加的：若舊格式殘留，也要一併清掉
     其中的 base，否則升級後第一支影片會拿舊量測值當習慣基準。回傳 true 表示有改動。 */
  function migrateModel(m) {
    if (!m || typeof m !== 'object' || m.v === 2) return false;
    delete m.base; delete m.bias; delete m.vm;
    for (const d of Object.values(m.dev || {})) {
      if (!d || typeof d !== 'object') continue;
      delete d.base; delete d.bias; delete d.vm;
    }
    m.v = 2;
    return true;
  }

  /* ───────────── 場景辨識（多訊號） ───────────── */
  const RX = {
    music: /\b(mv|m\/v|official (audio|video|music)|lyrics?|ost|soundtrack|playlist|lo-?fi|remix|album|live session|piano|acoustic|feat\.?)\b|歌詞|歌词|歌曲|音樂|音乐|純音樂|纯音乐|演唱會|演唱会|翻唱|專輯|专辑|舞蹈|宅舞|鋼琴|钢琴|混剪/i,
    action: /\b(gameplay|gaming|fps|valorant|apex|cs2|csgo|fortnite|minecraft|speedrun|esports|highlights?|trailer|walkthrough|let'?s play)\b|實況|实况|遊戲|游戏|電競|电竞|精華|精华|攻略|預告|预告|電影|电影|鬼畜|高燃/i,
    speech: /\b(podcast|lecture|tutorial|course|interview|news|talk|explained|review|vlog|audiobook|ted)\b|教學|教学|教程|課程|课程|講座|讲座|訪談|访谈|新聞|新闻|播客|開箱|开箱|評測|评测|說書|说书|有聲書|有声书|科普|知識|知识/i
  };
  const HOST = {
    music: /music\.youtube|spotify|soundcloud|bandcamp|kkbox|music\.apple|deezer|tidal|music\.163|y\.qq|music\.bilibili/,
    action: /twitch\.tv|kick\.com|live\.bilibili/,
    speech: /coursera|udemy|khanacademy|ted\.com|podcasts?\./,
    short: /tiktok|douyin|kuaishou/
  };
  // 路徑規則：SPA 站台靠網址就能判斷不少事（B站 /video、B站番劇、課程頁…）
  const PATH_RULES = [
    { re: /\/bangumi\//, scene: 'action', w: 0.8, why: '番劇' },
    { re: /\/cheese\//, scene: 'speech', w: 1.0, why: '課程' },
    { re: /\/festival\//, scene: 'action', w: 0.6, why: '活動頁' },
    { re: /\/list\/watchlater/, scene: null, w: 0, why: '' }
  ];

  const argmax = sc => {
    let b = 'speech', v = -Infinity;
    for (const k of SCENE_KEYS) if ((sc[k] ?? -Infinity) > v) { v = sc[k]; b = k; }
    return b;
  };

  // 多訊號評分：網址 / DOM 文字 / 時長 / 音訊特徵 /（選用）LLM
  // 回傳 { scores, signals }，signals 供介面顯示「為什麼判成這個場景」
  function sceneScores({ meta = {}, features = null, forced = null, llm = null, duration = 0 } = {}) {
    const host = meta.host || '';
    const path = meta.path || '';
    const text = `${meta.title || ''} ${meta.channel || ''} ${meta.keywords || ''} ${meta.desc || ''}`;
    const s = { speech: 0.2, music: 0, action: 0, short: 0 };
    const signals = [];
    for (const k of ['music', 'action', 'speech']) {
      if (RX[k].test(text)) { s[k] += 1.2; signals.push(`${k}:文字`); }
      if (HOST[k].test(host)) { s[k] += 0.8; signals.push(`${k}:網域`); }
    }
    // 短影音：主機、路徑、時長三種訊號（多個訊號同意時再加強）
    const shortHits =
      (HOST.short.test(host) ? 1 : 0) +
      (/\/(shorts|reels?)(\/|$)/.test(path) ? 1 : 0) +
      (duration > 0 && duration < 75 ? 1 : 0);
    if (shortHits) { s.short += 1.6 + 0.4 * shortHits; signals.push(`short:訊號×${shortHits}`); }
    for (const r of PATH_RULES) {
      if (r.scene && r.re.test(path)) { s[r.scene] += r.w; signals.push(`${r.scene}:${r.why}`); }
    }
    if (duration >= 3600) { s.speech += 0.3; signals.push('speech:長片'); }
    if (features) {
      s.speech += 1.6 * ramp(features.voice, 0.35, 0.65) + 1.0 * ramp(features.dip, 0.05, 0.25);
      s.music  += 1.4 * ramp(features.low, 0.25, 0.55) + 0.8 * (1 - ramp(features.dip, 0.02, 0.1)) + 0.6 * (1 - ramp(features.sd, 2, 6));
      s.action += 1.4 * ramp(features.sd, 4, 10) + 0.5 * ramp(features.low, 0.2, 0.5);
      signals.push('音訊特徵');
    }
    if (llm && SCENES[llm]) { s[llm] += 1.8; signals.push(`${llm}:LLM`); }
    if (forced && SCENES[forced]) { s[forced] += 100; signals.push(`${forced}:使用者固定`); }
    return { scores: s, signals };
  }

  /* ───────────── 片頭偏差的可信度 ─────────────
     樣本數越多越可信；偏差值本身很大時要打折（可能是誤判而不是穩定偏移） */
  const BIAS_CONF_SAMPLES = 6; // 累積 6 支影片以上就算可靠
  function biasConfidence(n, bias) {
    const s = clamp((Number(n) || 0) / BIAS_CONF_SAMPLES, 0, 1);
    const mag = clamp(Math.abs(Number(bias) || 0) / 8, 0, 1);
    return clamp(s * (1 - 0.5 * mag), 0, 1);
  }

  /* ───────────── 場景切換的原因（給介面說明用） ───────────── */
  const SWITCH_REASON_TEXT = {
    stable: '沒有變化',
    weak: '新訊號不夠明確，維持原本的場景',
    confirm: '連續兩次評估都勝出',
    cooldown: '剛切換過，先維持現況',
    switch: '訊號明確勝出',
    forced: '你在彈窗固定了場景',
    llm: 'LLM 的判斷'
  };
  const switchReasonText = reason => SWITCH_REASON_TEXT[reason] || '';

  /* ───────────── 場景切換的防抖動 ─────────────
     st: { scene, pending, wins, lastSwitchAt, now }
     規則：①要贏過目前場景一定幅度 ②連續兩次評估都贏 ③兩次切換至少隔一段時間
     → 同一支影片不會反覆換場景 */
  const SWITCH_MARGIN = 0.8;     // 一般切換門檻
  const SWITCH_MARGIN_FRESH = 1.2; // 剛切換過（30 秒內）需要更明確的證據
  const SWITCH_GAP = 15000;      // 兩次切換至少隔 15 秒
  const SWITCH_FRESH = 30000;    // 切換後 30 秒內視為「剛換過」
  const SWITCH_CONFIRM = 2;      // 連續幾次評估都贏才換

  function pickScene(scores, st = {}) {
    const scene = st.scene || 'speech';
    const now = st.now || 0;
    const lastSwitchAt = st.lastSwitchAt == null ? -Infinity : st.lastSwitchAt;
    const best = argmax(scores);
    if (best === scene) return { scene, changed: false, pending: null, wins: 0, reason: 'stable' };
    const margin = (scores[best] ?? 0) - (scores[scene] ?? 0);
    const since = now - lastSwitchAt;
    const minMargin = since < SWITCH_FRESH ? SWITCH_MARGIN_FRESH : SWITCH_MARGIN;
    if (margin < minMargin) return { scene, changed: false, pending: null, wins: 0, reason: 'weak' };
    if (since < SWITCH_GAP) return { scene, changed: false, pending: best, wins: st.wins || 0, reason: 'cooldown' };
    const wins = st.pending === best ? (st.wins || 0) + 1 : 1;
    if (!st.force && wins < SWITCH_CONFIRM) return { scene, changed: false, pending: best, wins, reason: 'confirm' };
    return { scene: best, changed: true, pending: null, wins: 0, reason: 'switch' };
  }

  /* ───────────── 增益漸變 ───────────── */
  // 以時間常數往目標逼近：g += (target-g)·(1-e^(-dt/τ))
  function rampStep(current, target, dt, tau) {
    if (!(dt > 0) || !(tau > 0)) return current;
    return current + (target - current) * (1 - Math.exp(-dt / tau));
  }
  // 場景自帶的時間常數：降增益快（怕太吵）、升增益慢（怕突然變大聲）
  const gainTau = (scene, delta) => {
    const S = SCENES[scene] || SCENES.speech;
    return delta < 0 ? S.tauDown : S.tauUp;
  };

  /* ───────────── 護欄回補 ─────────────
     護欄下壓（gOff < 0）後不會永久殘留：距離上次觸發滿 8 秒、且內容回到鎖定估計附近
     （drift 不超過 GUARD_DB/2 = 4.5 dB）時，每秒最多回補 1 dB，最高回到 0
     （= 鎖定當下的增益）。絕不為正：相對鎖定值只往下，只是能慢慢回到鎖定值。 */
  const GUARD_RECOVER_IDLE_MS = 8000;
  const GUARD_RECOVER_DRIFT_DB = 4.5;
  const GUARD_RECOVER_RATE = 1; // dB/秒
  function guardRecover(gOff, { idleMs = 0, drift = 0, dtSec = 0 } = {}) {
    if (!(gOff < 0)) return gOff;
    if (idleMs < GUARD_RECOVER_IDLE_MS) return gOff;
    if (drift > GUARD_RECOVER_DRIFT_DB) return gOff;
    const dt = Math.max(0, Number(dtSec) || 0);
    return Math.min(0, gOff + GUARD_RECOVER_RATE * dt);
  }

  /* ───────────── 版本比較（更新通知用） ───────────── */
  // "v3.2.0"、"3.2"、"3.2.0-beta.1" 都能比：忽略 v 前綴與 +build，
  // 缺少的段視為 0（3.2 == 3.2.0），預發布版（-beta）比同號正式版小。
  function parseVersion(v) {
    const raw = String(v ?? '').trim().replace(/^v/i, '').split('+')[0];
    const dash = raw.indexOf('-');
    const corePart = dash < 0 ? raw : raw.slice(0, dash);
    const pre = dash < 0 ? '' : raw.slice(dash + 1);
    const nums = corePart.split('.').map(x => {
      const n = parseInt(x, 10);
      return Number.isFinite(n) ? n : 0;
    });
    while (nums.length && nums[nums.length - 1] === 0) nums.pop(); // 去掉尾端的 0：3.2.0 與 3.2 相同
    return { nums, pre };
  }

  function comparePre(a, b) {
    if (!a && !b) return 0;
    if (!a) return 1;    // 正式版 > 預發布版
    if (!b) return -1;
    const as = a.split('.'), bs = b.split('.');
    for (let i = 0; i < Math.max(as.length, bs.length); i++) {
      const x = as[i], y = bs[i];
      if (x === undefined) return -1;
      if (y === undefined) return 1;
      const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
      if (nx && ny) { const d = Number(x) - Number(y); if (d) return d > 0 ? 1 : -1; }
      else if (nx !== ny) return nx ? -1 : 1;  // semver：數字識別碼 < 字母識別碼
      else if (x !== y) return x > y ? 1 : -1;
    }
    return 0;
  }

  // 回傳 1（a 比 b 新）、0（相同）、-1（a 比 b 舊）
  function compareVersions(a, b) {
    const x = parseVersion(a), y = parseVersion(b);
    for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
      const d = (x.nums[i] || 0) - (y.nums[i] || 0);
      if (d) return d > 0 ? 1 : -1;
    }
    return comparePre(x.pre, y.pre);
  }

  const isNewerVersion = (latest, current) => compareVersions(latest, current) > 0;

  /* ───────────── 換片看門狗用：網址鍵 ─────────────
     把網址化成「是不是同一支影片」的鍵：忽略 hash 與追蹤參數（spm_id_from、vd_source、t…），
     只留路徑與影片識別參數（v/bvid/p/id/list）。看門狗用它判斷 SPA 換頁是不是真的換了內容，
     避免網站在同一支影片上補參數時被誤判成換片。 */
  function pageKey(href) {
    try {
      const u = new URL(href, 'http://x/');
      const q = ['v', 'bvid', 'p', 'id', 'list']
        .filter(k => u.searchParams.has(k))
        .map(k => k + '=' + u.searchParams.get(k))
        .join('&');
      return u.pathname + (q ? '?' + q : '');
    } catch { return String(href || ''); }
  }

  /* 換片看門狗用：判斷網址像不像「影片播放頁」。
     只有播放頁 → 播放頁 的 SPA 導覽才啟動看門狗，避免從影片頁點到首頁／訊息／搜尋等
     非影片頁時（舊播放器還留在頁面上）被誤認為「換片卡住」。 */
  function isWatchUrl(href) {
    try {
      const u = new URL(href, 'http://x/');
      if (u.searchParams.has('v') || u.searchParams.has('bvid')) return true;
      return /\/(video|watch|shorts?|reels?|play|embed|ep|v|live)(\/|$)/i.test(u.pathname);
    } catch { return false; }
  }

  return {
    clamp, ramp, db2lin, lin2db, msToLufs, meanOf, median, ABS_GATE_MS, LIVE_GATE_MS,
    gatedLufs, medianLufs, histLufs, histMedianLufs,
    SCENES, SCENE_KEYS, REL, DEFAULT_BASE, baseFor, offsetsFor, resolveTarget, targetGain, calGain,
    DEVICES, DEVICE_KEYS, deviceOf, targetForDevice, settingsForDevice,
    modelForDevice, seedDeviceModel, deviceModelRef, resolveTargetForDevice,
    LEARN_W, LEARN_CLAMP, LEARN_MAX, LEARN_BIG, LEARN_HUGE, LEARN_IMPLICIT_STEP,
    normalizeDelta, streakFactor, applyLearn, biasUpdate, freezeBaseline, baselineSample, migrateModel,
    RX, HOST, PATH_RULES, argmax, sceneScores,
    SWITCH_MARGIN, SWITCH_MARGIN_FRESH, SWITCH_GAP, SWITCH_FRESH, SWITCH_CONFIRM, pickScene,
    rampStep, gainTau, guardRecover, GUARD_RECOVER_IDLE_MS, GUARD_RECOVER_DRIFT_DB, GUARD_RECOVER_RATE,
    parseVersion, compareVersions, isNewerVersion, pageKey, isWatchUrl,
    BIAS_CONF_SAMPLES, biasConfidence, SWITCH_REASON_TEXT, switchReasonText
  };
});
