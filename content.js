// Auto Loudness v3.4.2 — content script（每個 frame 各跑一份）
// 訊號鏈：media element → GainNode(AGC) → WaveShaper(軟限幅) → destination
//         └→ K-weighting → Analyser（響度量測，前饋式，不會和你的音量鍵打架）
(() => {
  'use strict';
  if (window.__autoLoudness) return;
  window.__autoLoudness = true;

  /* ───────────── 工具 ─────────────
     純邏輯（響度計算、學習權重、目標響度、場景評分、漸變數學）集中在 core.js，
     內容腳本與 Node 測試共用同一份實作，兩邊不會各講各的。 */
  const Core = globalThis.ALCore;
  if (!Core) { console.error('[AutoLoudness] core.js 未載入，無法運作'); return; }
  const {
    clamp, db2lin, lin2db, msToLufs, meanOf,
    gatedLufs, medianLufs, histLufs, histMedianLufs, SCENES, REL,
    resolveTargetForDevice, targetGain, calGain, deviceOf, deviceModelRef, modelForDevice, DEVICES, DEVICE_KEYS, applyLearn, biasUpdate,
    baselineSample, migrateModel,
    LEARN_IMPLICIT_STEP, guardRecover,
    argmax, sceneScores, pickScene, gainTau, pageKey, isWatchUrl,
    biasConfidence, switchReasonText
  } = Core;
  const vol = el => (el.muted ? 0 : el.volume);
  const log = (...a) => console.debug('[AutoLoudness]', ...a);

  /* ───────────── 場景定義 ─────────────
     o: 預設目標響度(LUFS)  tauDown/tauUp: 降/升增益時間常數(秒)
     boost/cut: 最大增益/衰減(dB)  knee: 軟限幅起點(線性振幅) */
  const START_DB = -9;        // 影片一開始先壓低，等量到音量再到位（避免大聲影片一開頭就炸）
  const CAL_BLOCKS = 30;      // 累積 3 秒有效音訊後鎖定（保留抗片頭干擾的餘裕：1 秒大聲片頭只占 1/3，中位數仍會選正片）
  const CAL_MAX_MS = 15000;   // 聲音很零碎時，最多 15 秒也鎖定
  const GUARD_DB = 9;         // 護欄：鎖定後整段超過目標這麼多 dB 才再壓一次
  const GUARD_TAU = 0.6;      // 護欄下壓的時間常數（秒）：平順收斂，不瞬間跳變
  const GUARD_FAST_DB = 7;    // 即時護欄：短窗（約 1 秒）超過目標這麼多就立刻下壓（防炸耳）
  const GUARD_FAST_TAU = 0.12;// 即時護欄下壓的時間常數（秒）：要快到來不及傷耳
  const CAL_BOOST_MAX = 6;    // 校準期間最多只加這麼多 dB（片頭淡入／靜音容易被誤估成「很小聲」）
  const CAL_TAU_FIRST = 0.25; // 第一次估計：快速到位（但仍以漸變進行）
  const CAL_TAU_FINE = 1.0;   // 後續微調：慢，避免來回抽動
  const CAL_LOCK_TAU = 1.0;   // 鎖定後補上被校準上限壓住的增益：時間常數（秒）
  const CORRECT_DIFF_DB = -6; // 30 秒一次性修正：中位數比鎖定估計安靜 ≥6 dB 才動作
  const CORRECT_TAU = 5.0;    // 一次性修正的漸變時間常數（秒）
  const CORRECT_BOOST_MAX = 12; // 一次性修正最多補回 12 dB
  const LIVE_MS = Math.pow(10, (-50 + 0.691) / 10); // -50 LUFS 對應的均方值（「這區塊有聲音」的門檻）
  const META_REFRESH = 15000; // SPA 站台多久重讀一次標題／標籤
  let lastGestureAt = -1e9;   // 最近一次使用者操作的時間（用來分辨「網站自己改音量」與「使用者調音量」）

  function makeCurve(knee) {
    const N = 2048, top = 0.97, r = top - knee, a = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const x = (i / (N - 1)) * 2 - 1, ax = Math.abs(x);
      const y = ax <= knee ? ax : knee + r * Math.tanh((ax - knee) / r);
      a[i] = Math.sign(x) * y;
    }
    return a;
  }

  /* ───────────── 設定與學習資料 ───────────── */
  let settings = { disabledHosts: [], siteScene: {}, guard: true, llm: { enabled: false } };
  let model = {};
  const alive = () => { try { return !!chrome.runtime?.id; } catch { return false; } };

  async function loadState() {
    try {
      const r = await chrome.storage.local.get(['settings', 'model']);
      settings = { ...settings, ...(r.settings || {}) };
      model = r.model || {};
      if (model.v !== 2) { // 量測改為左右聲道功率相加（BS.1770），舊的內容響度資料作廢，偏好偏移保留
        await updateModel(m => { migrateModel(m); });
      }
    } catch { /* 擴充功能剛更新，忽略 */ }
  }
  try {
    chrome.storage.onChanged.addListener(ch => {
      if (ch.model) model = ch.model.newValue || {};
      if (ch.settings) {
        settings = { ...settings, ...(ch.settings.newValue || {}) };
        for (const e of active) { e.retarget(); e.decide(true); } // 立即套用目標響度／固定場景
      }
    });
  } catch {}

  const period = () => { const h = new Date().getHours(); return h >= 23 || h < 7 ? 'night' : 'day'; };
  const devKey = () => deviceOf(settings);              // 目前指定的輸出裝置（耳機／喇叭／未指定）
  const devModel = () => modelForDevice(model, devKey()); // 這個裝置看得到的學習資料

  // 目標響度 = 這個網站的基準（依你的習慣推算）+ 場景修正 + 學到的偏移（全站/場景/時段/網站/網站×場景）
  // 手動模式（音量測試頁指定）優先；以上全部依輸出裝置分開記住；實際計算在 core.js，Node 測試可以驗證
  function targetParts(scene) {
    return resolveTargetForDevice({ model, settings, device: devKey(), scene, host: location.hostname, period: period() });
  }
  const targetLufs = scene => targetParts(scene).value;

  // 影片識別：站點 + 路徑 + 少數代表影片的參數（YouTube 的 v、B站的 p 分P）
  function videoKey() {
    const u = new URL(location.href);
    const q = ['v', 'p', 'bvid', 'id'].filter(k => u.searchParams.has(k)).map(k => `${k}=${u.searchParams.get(k)}`).join('&');
    return u.hostname + u.pathname + (q ? '?' + q : '');
  }

  function pruneModel(m) {
    const cap = (obj, n) => { if (!obj) return; const ks = Object.keys(obj); for (let i = 0; i < ks.length - n; i++) delete obj[ks[i]]; };
    const one = x => { cap(x.vm, 200); cap(x.h, 300); cap(x.base, 300); cap(x.bias, 300); cap(x.hs, 600); cap(x.biasN, 300); };
    one(m);
    for (const d of Object.values(m.dev || {})) if (d && typeof d === 'object') one(d);
  }

  // 讀最新 → 修改 → 寫回（多個分頁/frame 同時寫時盡量不互相覆蓋）
  async function updateModel(fn) {
    if (!alive()) return;
    try {
      const r = await chrome.storage.local.get('model');
      const m = r.model || {};
      fn(m);
      pruneModel(m);
      model = m;
      await chrome.storage.local.set({ model: m });
    } catch {}
  }

  // 一次調整同時分攤給 5 個層級：同情境立刻全額生效，其他情境也會部分受益
  // 權重、限幅、邊界處理（單次大幅調整只學一部分）都放在 core.js，Node 測試可以驗證
  async function learn(scene, deltaDb, streak = 0, step = 1) {
    if (settings.learn === false) return null; // 使用者關閉了「從調整中學習」
    const host = location.hostname, per = period(), dev = devKey();
    let info = null;
    await updateModel(m => {
      // 耳機／喇叭各自學；未指定裝置時就是共用的頂層資料。第一次切到該裝置時從共用資料長出來
      info = applyLearn(deviceModelRef(m, dev), { scene, host, period: per, deltaDb, streak, step });
    });
    if (info) log('learned', `${scene} ${info.d > 0 ? '+' : ''}${info.d.toFixed(1)} dB${info.factor > 1 ? ` (x${info.factor})` : ''}`);
    return info;
  }

  // 習慣基準：觀察你最初幾支影片「內容響度 × 你的網站音量」的中位數，作為目標響度的起點
  async function recordBaseline(L) {
    const host = location.hostname, dev = devKey();
    const cur = devModel().base?.[host];
    // 只有 v 已建立且凍結才算定案；舊資料 frozen=true, v=null 會繼續觀察（見 core.js baselineSample）
    if (cur?.frozen && cur.v != null) return;
    await updateModel(m => {
      const target = deviceModelRef(m, dev);
      const b = (target.base ||= {})[host] ||= { xs: [], v: null, frozen: false };
      baselineSample(b, L);
    });
  }

  /* ───────────── 網頁語意線索（多訊號） ─────────────
     B站的 DOM 會改版，所以不押在單一選擇器上：多組候選都取一次，抓到的文字合併判斷。
     判斷本身（文字規則、網域規則、路徑規則、時長）在 core.js，Node 測試可以驗證。 */
  const SEL = {
    title: ['#viewbox_report h1', 'h1.video-title', 'h1[title]', 'h1'],
    channel: [
      'ytd-channel-name a', '#channel-name a', '[itemprop=author] [itemprop=name]',
      '.up-name', '.video-info-owner__name', '.video-owner-info .up-name', '.bili-video-section__title'
    ],
    tags: [
      '.tag-link', '.video-tag-container a', '.video-tags-container a', '.firstchannel-tag',
      '.secondchannel-tag', '.tag-panel a', '[class*="tag-link"]', '[class*="video-tag"] a'
    ],
    desc: ['.video-desc-container', '.basic-desc-info', '.video-desc', '.desc-info-text', '.video-desc-info']
  };
  const pickText = sels => {
    for (const s of sels) {
      for (const n of document.querySelectorAll(s)) {
        const t = (n.textContent || '').trim();
        if (t) return t.slice(0, 200);
      }
    }
    return '';
  };
  const joinText = (sels, max = 12) => {
    const out = [];
    for (const s of sels) {
      for (const n of document.querySelectorAll(s)) {
        const t = (n.textContent || '').trim();
        if (t && !out.includes(t)) out.push(t);
        if (out.length >= max) return out.join(' ');
      }
    }
    return out.join(' ');
  };

  function getMeta(el) {
    const og = n => document.querySelector(`meta[property="${n}"],meta[name="${n}"]`)?.content || '';
    const title = (og('og:title') || pickText(SEL.title) || document.title || '').slice(0, 160);
    const channel = (pickText(SEL.channel) || og('og:site_name') || '').slice(0, 80);
    const tags = joinText(SEL.tags);
    const desc = (og('og:description') || og('description') || pickText(SEL.desc)).slice(0, 240);
    return {
      host: location.hostname,
      path: location.pathname,
      title,
      channel,
      keywords: `${og('keywords')} ${tags}`.slice(0, 240),
      desc,
      duration: Number.isFinite(el.duration) ? el.duration : 0
    };
  }

  async function askLLM(meta) {
    if (!settings.llm?.enabled || !alive()) return null;
    try {
      return await Promise.race([
        chrome.runtime.sendMessage({ type: 'classify', meta: { host: meta.host, title: meta.title, channel: meta.channel } }),
        new Promise(r => setTimeout(() => r(null), 5000))
      ]);
    } catch { return null; }
  }

  /* ───────────── 音訊引擎（每個 media element 一個） ───────────── */
  let ctx = null;
  let ctxProbe = null;   // 正在進行中的啟動嘗試（避免同時發起多個 resume）
  let ctxDownSince = 0;  // context 最後一次不是 running 的時間（0＝正常）
  const resumeCtx = () => { if (ctx && ctx.state !== 'running') ctx.resume().catch(() => {}); };
  const getCtx = () => {
    if (!ctx) {
      ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'playback' });
      // context 被暫停時（分頁在背景、音訊不可聽、裝置被搶走）已經接管的元素會跟著停住，
      // 而且 Chrome 不會自己復活 → 盯著狀態，一有變化就 resume
      try {
        ctx.onstatechange = () => {
          if (ctx.state === 'running') { ctxDownSince = 0; return; }
          ctxDownSince = performance.now();
          log('ctx →', ctx.state, '（接管中的影片可能停住，立刻 resume）');
          resumeCtx();
        };
      } catch {}
    }
    return ctx;
  };

  /* 一定要 AudioContext 真的在跑，才可以接管媒體元素 ──
     createMediaElementSource() 是不可逆的：元素一旦接上，聲音與播放就由這個 context 決定。
     實測（Chrome 158）：context 還在 suspended 時接上 → 影片永遠不會前進；
     之後網站換 src 也永遠載不進來（readyState 停在 0），播放器整個卡死、頁面看起來像死掉。
     所以「使用者有互動過」不等於「context 在跑」，不能拿它當放行條件。 */
  async function ensureCtxRunning() {
    const c = getCtx();
    if (c.state === 'running') { ctxDownSince = 0; return true; }
    if (!ctxProbe) {
      ctxProbe = (async () => {
        try { await Promise.race([c.resume(), new Promise(r => setTimeout(r, 400))]); } catch {}
        return c.state === 'running';
      })().finally(() => { ctxProbe = null; });
    }
    return ctxProbe;
  }


  class Engine {
    constructor(el) {
      const c = getCtx();
      this.el = el;
      this.src = c.createMediaElementSource(el); // 可能 throw（已被接管）

      this.gain = c.createGain();
      this.shaper = c.createWaveShaper();
      this.shaper.oversample = '2x';

      // ITU-R BS.1770 K-weighting：高通 38Hz + 高頻擱架 +4dB
      this.hp = c.createBiquadFilter();
      this.hp.type = 'highpass'; this.hp.frequency.value = 38.13547; this.hp.Q.value = 0.5003;
      this.shelf = c.createBiquadFilter();
      this.shelf.type = 'highshelf'; this.shelf.frequency.value = 1681.974; this.shelf.gain.value = 3.9998;
      this.kAn = c.createAnalyser(); this.kAn.fftSize = 16384; this.kAn.smoothingTimeConstant = 0;
      this.sAn = c.createAnalyser(); this.sAn.fftSize = 4096; this.sAn.smoothingTimeConstant = 0;

      this.src.connect(this.gain);
      this.gain.connect(this.shaper);
      this.shaper.connect(c.destination);
      // 量測用：先升成雙聲道（單聲道影片左右喇叭都會出聲），K 加權後左右分開量，功率相加
      this.mix = c.createGain();
      this.mix.channelCount = 2; this.mix.channelCountMode = 'explicit'; this.mix.channelInterpretation = 'speakers';
      this.split = c.createChannelSplitter(2);
      this.kAnR = c.createAnalyser(); this.kAnR.fftSize = this.kAn.fftSize; this.kAnR.smoothingTimeConstant = 0;
      this.src.connect(this.mix); this.mix.connect(this.hp); this.hp.connect(this.shelf); this.shelf.connect(this.split);
      this.split.connect(this.kAn, 0); this.split.connect(this.kAnR, 1);
      this.src.connect(this.sAn);

      this.buf = new Float32Array(this.kAn.fftSize);
      this.bufR = new Float32Array(this.kAn.fftSize);
      this.specBuf = new Float32Array(this.sAn.frequencyBinCount);

      this.blocks = [];      // 每 100ms 一個區塊的均方能量（已除以 v²，等於「內容本身」的響度）
      this.specHist = [];    // {low, voice} 頻譜比例歷史
      this.g = 0;            // 目前「實際套用」的增益 (dB)（由 WebAudio 平滑後讀回來）
      this.gT = 0;           // 目標增益 (dB)：所有變更都往這裡逼近，不會瞬間跳
      this.gTau = 0.2;       // 這段漸變的時間常數
      this.gOff = 0;         // 護欄累計下壓量（只往下壓，可緩慢回補到鎖定值 0 為止）
      this.recoverAt = 0;    // 上次護欄回補的時間（控制每秒最多回補 1 dB）
      this.lastT = null;
      this.lastSpec = 0;
      this.phase = 'calibrating';
      this.lockScene = null;                       // 鎖定當下的場景：鎖定後所有增益計算都用它，不隨場景切換改變
      this.lockedAt = 0;                           // 鎖定時間（判斷鎖定後有沒有調整音量／nudge）
      this.corrected = false;                      // 約 30 秒的一次性偏小聲修正（每支影片最多一次）
      this.calStart = performance.now();
      this.firstEst = false;
      this.guardAt = 0;
      this.lastVolAt = 0; // 使用者最後一次「真的在調音量」的時間（網站自行改音量不算，見 onVol）
      this.hist = new Uint32Array(140); this.histN = 0;
      this.calC = null; this.estC = null; this.finalized = false; this.useBias = true;
      this.memC = undefined; this.vKey = null; this.vDur = NaN; this.memDur = null;
      this.isLive = false;                         // 直播（duration 無限長）：不學習慣基準與片頭偏差
      this.guardReason = null; this.guardOver = 0; // 護欄觸發的原因（介面要說明為什麼被壓低）
      this.sceneSwitch = null;                     // 最近一次場景切換 {from,to,at,reason,text,signals}
      this.lastEval = performance.now();
      this.lastCtl = performance.now();
      this.lastMeta = performance.now();
      this.pending = null; this.wins = 0; this.lastSwitchAt = -Infinity;
      this.llmScene = null;
      this.volTimer = 0;
      this.lastCs = null;
      this.signals = [];
      this.volStreak = { dir: 0, n: 0, at: 0 }; // 同方向連續調整 → 加速收斂
      this.ignoreVolUntil = 0;                 // seek／變速後短時間內的音量調整不算數
      this.playedOnce = false;                 // 真的有播放過（自癒判斷用）
      this.wasPlaying = false;                 // 停滯前是不是正在播放（自癒時才會自動續播）
      this.lastCt = null;                      // 上一次看到的 currentTime（算停滯用）
      this.stallSince = 0;                     // 從什麼時候開始不再前進
      this.loadStartedAt = 0;                  // 最近一次 loadstart 的時間
      this.reloadTried = false;                // 是否已經試過 el.load() 自癒（最後手段，每支影片一次）
      this.healStage = 0;                      // 自癒階段：0 沒動作、1 只推播放、2 已判定不動
      this.healAt = 0;                         // 進入目前階段的時間
      this.sawCtxDown = false;                 // 這支影片期間 context 有沒有被暫停過

      // v0＝影片「第一次真的有聲音」時的音量（增益公式的基準）；vC＝已認可的音量。
      // 靜音（muted 或 volume 0）時不能先記基準，否則之後開聲音會被當成「使用者大幅調大」→ 爆音。
      const vNow = vol(el);
      this.vC = Math.max(vNow, 0.05);
      this.v0 = vNow >= 0.02 ? this.vC : null;
      this.settleUntil = performance.now() + 2000; // 起始 2 秒內站點自己改音量不算使用者操作
      this.meta = getMeta(el);
      this.metaS = sceneScores({ meta: this.meta, duration: this.meta.duration }).scores;
      this.scene = 'speech';
      // 直接從起始壓低值開始：大聲開場的第一拍就要被保護到，不能先從 0 dB 慢慢落下
      this.gain.gain.value = db2lin(START_DB);
      this.gT = START_DB; this.g = START_DB;
      this.setScene(argmax(this.scores()));
      this.metaDue = performance.now() + 1200; // 等標題更新後再讀一次（SPA 站台）

      el.addEventListener('volumechange', () => this.onVol());
      el.addEventListener('loadedmetadata', () => this.reset());
      el.addEventListener('emptied', () => this.reset());
      el.addEventListener('durationchange', () => this.tryMem()); // 直播 metadata 可能稍後才變 Infinity／變成有限長度
      el.addEventListener('ended', () => this.finalize());
      el.addEventListener('loadstart', () => { this.loadStartedAt = performance.now(); this.reloadTried = false; });
      el.addEventListener('playing', () => { this.playedOnce = true; this.wasPlaying = true; });
      el.addEventListener('seeking', () => { this.ignoreVolUntil = performance.now() + 2000; });
      el.addEventListener('seeked', () => { this.ignoreVolUntil = performance.now() + 2000; });
      el.addEventListener('ratechange', () => { this.rateAt = performance.now(); this.ignoreVolUntil = this.rateAt + 1500; });
      this.tryMem();
    }

    // 平順化：所有增益變更都經過這裡，以時間常數往目標逼近（不會瞬間跳變）
    // tau 省略時用場景自帶的時間常數：降得快（怕太吵）、升得慢（怕突然變大聲）
    rampTo(targetDb, tau, force) {
      const t = clamp(targetDb, -40, 30);
      if (!force && Math.abs(t - this.gT) < 0.05) return t; // 目標沒變就不重新排時間軸
      const useTau = tau ?? gainTau(this.scene, t - this.gT);
      this.gT = t;
      this.gTau = useTau;
      this.gain.gain.setTargetAtTime(db2lin(t), ctx.currentTime, useTau);
      return t;
    }
    // 讀回 WebAudio 實際套用的增益（setTargetAtTime 平滑進行中，.value 就是當下值）
    syncGain() {
      this.g = lin2db(this.gain.gain.value);
      return this.g;
    }
    // 重新計算目標響度（目標響度由使用者掌控：手動值優先，其次是習慣基準 + 學到的偏移）
    refreshTarget() {
      // 鎖定後場景切換只影響顯示與學習歸屬；目標響度仍用鎖定當下的場景（音量不跟著場景跳動）
      const scene = this.phase === 'locked' && this.lockScene ? this.lockScene : this.scene;
      const p = targetParts(scene);
      this.O = p.value;
      this.offsets = p.offsets;
      return p;
    }
    // 目前這支影片的目標增益（含護欄累計下壓量）
    gainTargetFor(C) {
      const S = SCENES[this.phase === 'locked' && this.lockScene ? this.lockScene : this.scene];
      // v0 還沒建立（這支影片還沒真的發出聲音）→ 先用目前音量當基準，等有聲音再由 onVol/tick 定案
      const v0 = this.v0 ?? Math.max(vol(this.el), 0.05);
      return targetGain(this.O, C, S, lin2db(v0)) + this.gOff;
    }
    // 使用者實際聽到的響度：內容響度（已扣掉網站音量）+ 網站音量 + 目前套用的增益
    // 等同 O + 20·log10(v/v0) + （當下內容與鎖定估計的差） + 護欄下壓量
    outputLufs() {
      if (this.lastCs == null) return null;
      const v = Math.max(vol(this.el), 0.02);
      return this.lastCs + lin2db(v) + this.g;
    }

    setScene(name) {
      if (!SCENES[name]) return;
      const S = SCENES[name];
      this.scene = name;
      this.shaper.curve = makeCurve(S.knee);
      // 校準階段場景改變 → 目標響度與增益跟著更新；鎖定後只更新顯示／學習歸屬與軟限幅曲線，
      // 不改變用於增益的 this.O，也不 rampTo（「開頭校準、之後鎖定」）
      if (this.phase !== 'locked') this.refreshTarget();
      log('scene →', name, `target ${this.O.toFixed(1)} LUFS`);
    }

    reset() {
      this.finalize();
      const now = performance.now();
      this.blocks = []; this.specHist = []; this.lastT = null;
      this.phase = 'calibrating'; this.lockScene = null;
      this.lockedAt = 0; this.corrected = false;
      this.calStart = now; this.firstEst = false; this.guardAt = 0;
      this.settleUntil = now + 2000;
      this.metaDue = now + 1200;
      this.llmScene = null; this.pending = null; this.wins = 0;
      this.lastEval = now; this.lastCtl = now; this.lastMeta = now;
      const vNow = vol(this.el);
      this.vC = Math.max(vNow, 0.05);
      this.v0 = vNow >= 0.02 ? this.vC : null;   // 新片一開始若靜音，等真的發出聲音再定基準
      this.hist.fill(0); this.histN = 0; this.calC = null; this.estC = null; this.useBias = true;
      this.memC = undefined; this.vKey = null; this.vDur = NaN; this.memDur = null; this.finalized = false;
      this.isLive = false;
      this.gOff = 0;
      this.recoverAt = 0;
      this.guardReason = null; this.guardOver = 0;
      this.volStreak = { dir: 0, n: 0, at: 0 };
      this.ignoreVolUntil = now + 1000;
      // 換片＝新的一次：自癒狀態要歸零，否則上一支影片用掉的「最後手段」會讓下一支無法自癒
      this.lastCt = null; this.stallSince = 0; this.sawCtxDown = false;
      this.reloadTried = false; this.healStage = 0; this.healAt = 0;
      // 換片時直接回到保守的起始值（元素此時尚未出聲）：若慢慢回落，大聲開場的前幾拍會爆
      const t0 = ctx.currentTime;
      this.gain.gain.cancelScheduledValues(t0);
      this.gain.gain.setValueAtTime(db2lin(START_DB), t0);
      this.gT = START_DB; this.g = START_DB;
      this.tryMem();
    }

    async refreshMeta() {
      const m = getMeta(this.el);
      this.meta = m;
      this.metaS = sceneScores({ meta: m, duration: m.duration }).scores;
      this.decide(true);
      const s = await askLLM(m);
      if (s && SCENES[s]) { this.llmScene = s; this.decide(true); }
    }

    /* ── 隱式學習：使用者動音量 → 累計 dB 差 → 更新該情境的目標響度 ──
       邊界情況不算調整：靜音、seek 之後的補償性調整、變速後的調整、起始 2 秒內的站點自動調整 */
    onVol() {
      if (hostDisabled()) return;
      const now = performance.now();
      const v = vol(this.el);
      if (v < 0.02) {                                     // 靜音／近零：不學，也不更新已認可的音量
        clearTimeout(this.volTimer); this.volTimer = 0;
        return;
      }
      if (this.v0 == null) {                              // 這支影片第一次真的發出聲音 → 現在才是基準
        this.v0 = Math.max(v, 0.05); this.vC = this.v0;
        this.settleUntil = Math.max(this.settleUntil, now + 1200);
        log('v0 建立於', lin2db(this.v0).toFixed(1), 'dB');
        return;
      }
      if (now < this.settleUntil) {                       // 起始／剛換基準的緩衝期：只跟隨音量，不學習
        const prev = this.v0;
        this.vC = Math.max(v, 0.05); this.v0 = this.vC;
        this.holdOutputOnSiteVol(prev);
        return;
      }
      // 網站自己改音量（近 1.5 秒內沒有使用者操作）→ 把它當成新的基準，而不是「使用者調音量」。
      // 否則網站（TikTok、抖音、廣告…）一次 +20 dB 的內部調整會直接放大到耳機裡。
      // 這條路徑「不更新 lastVolAt」：護欄與 30 秒修正才不會把網站的調整誤判成使用者剛調過而白白讓路。
      // 鎖定後也會立刻重算增益把輸出拉回目標（見 holdOutputOnSiteVol）：網站自己調大或調小，
      // 聽到的音量都維持在鎖定的目標，不跟著忽大忽小，也不會變成爆音。
      if (now - lastGestureAt > 1500) {
        const prev = this.v0;
        const d = lin2db(v / this.vC);
        this.v0 = this.vC = Math.max(v, 0.05);
        this.settleUntil = now + 800;                     // 後續網站還可能接著調，先忽略一段（不學習）
        this.holdOutputOnSiteVol(prev);
        if (Math.abs(d) > 0.5) log('網站自行改音量', d.toFixed(1), 'dB → 重新定基準並維持輸出（不學）');
        return;
      }
      this.lastVolAt = now;                               // 確認是使用者操作：拖曳中也持續更新，護欄才不會中途介入
      clearTimeout(this.volTimer);
      this.volTimer = setTimeout(() => this.commitVol(), 700); // 拖滑桿會連發，停手 0.7 秒才結算
    }
    /* ── 網站自行改音量時，鎖定後仍維持目標輸出 ──
       校準階段每個 tick 都用新的 v0 重算增益，輸出本來就不受影響；鎖定階段不會重算，
       不補償的話：網站把元素音量 +20 dB → 原封不動放大到耳機（爆音）；-20 dB → 突然變小聲。
       這裡把增益平順移到「以新 v0 計算的鎖定增益」：
         ・網站調大 → 快速壓回（τ = GUARD_FAST_TAU，怕爆音）
         ・網站調小 → 較慢補回（τ = GUARD_TAU，怕突兀）
       gOff（護欄下壓量）照常計入，回補節奏不變；使用者的手勢調整走的是 vC（相對音量），不走這裡。 */
    holdOutputOnSiteVol(prevV0) {
      if (this.phase !== 'locked') return;
      const C = this.estC != null ? this.estC : this.lastCs;
      if (C == null || !(prevV0 > 0) || !(this.v0 > 0)) return;
      const raised = this.v0 > prevV0 * 1.0001;           // 網站把音量調大 → 增益要往下壓
      this.rampTo(this.gainTargetFor(C), raised ? GUARD_FAST_TAU : GUARD_TAU, true);
    }
    async commitVol() {
      this.volTimer = 0;
      const now = performance.now();
      const v = vol(this.el);
      if (v < 0.02) return;                               // 靜音不算調整
      const delta = lin2db(v / this.vC);
      this.vC = Math.max(v, 0.05);
      if (Math.abs(delta) < 0.5) return;                   // 太小的不值得學
      if (now < this.ignoreVolUntil) {                     // seek／變速後的調整不算數
        log('skip learn (seek/rate)');
        return;
      }
      // 同方向連續調整 → 加速收斂（連續調兩三次代表偏好很明確）
      const dir = Math.sign(delta);
      const st = this.volStreak;
      st.n = (st.dir === dir && now - st.at < 120000) ? st.n + 1 : 0;
      st.dir = dir; st.at = now;
      // 隱式調整只學完整行為的一半（在 normalizeDelta 之後套用）、不套用連續調整的放大（彈窗的明確表態仍走 nudge 的完整步長）
      await learn(this.scene, delta, 0, LEARN_IMPLICIT_STEP);
      this.refreshTarget();
      this.lastVolAt = now;
    }

    /* ── 頻譜 / 動態特徵 ── */
    sampleSpectrum() {
      this.sAn.getFloatFrequencyData(this.specBuf);
      const bw = ctx.sampleRate / this.sAn.fftSize;
      let low = 0, voice = 0, tot = 0;
      for (let i = 1; i < this.specBuf.length; i++) {
        const f = i * bw;
        if (f < 50 || f > 16000) continue;
        const p = Math.pow(10, this.specBuf[i] / 10);
        tot += p;
        if (f < 250) low += p; else if (f >= 300 && f <= 3400) voice += p;
      }
      if (tot <= 1e-12) return;
      this.specHist.push({ low: low / tot, voice: voice / tot });
      if (this.specHist.length > 20) this.specHist.shift();
    }

    features() {
      if (this.blocks.length < 40 || this.specHist.length < 6) return null;
      const low = meanOf(this.specHist.map(s => s.low));
      const voice = meanOf(this.specHist.map(s => s.voice));
      const dbs = this.blocks.map(msToLufs);
      const live = dbs.filter(d => d > -70);
      if (live.length < 20) return null;
      const med = [...live].sort((a, b) => a - b)[live.length >> 1];
      const dip = dbs.filter(d => d < med - 12).length / dbs.length; // 停頓比例（語音高、音樂低）
      const win = [];
      for (let i = 0; i + 4 <= this.blocks.length; i += 4) win.push(msToLufs(meanOf(this.blocks.slice(i, i + 4))));
      const lw = win.filter(d => d > -70);
      const mu = meanOf(lw);
      const sd = Math.sqrt(meanOf(lw.map(d => (d - mu) ** 2))); // 響度起伏（動作/遊戲高）
      return { low, voice, dip, sd };
    }

    // 多訊號評分：網址路徑／DOM 文字／時長／音訊特徵／（選用）LLM —— 規則都在 core.js
    scores() {
      const r = sceneScores({
        meta: this.meta,
        features: this.features(),
        forced: settings.siteScene?.[location.hostname],
        llm: this.llmScene,
        duration: this.meta?.duration || 0
      });
      this.signals = r.signals;
      return r.scores;
    }

    // 場景切換有防抖動：贏過目前場景一定幅度、連續兩次評估都贏、兩次切換至少隔 15 秒
    // → 同一支影片不會反覆換場景（規則在 core.js，Node 測試可以驗證）
    decide(force) {
      const forced = settings.siteScene?.[location.hostname];
      if (forced && SCENES[forced]) {
        const from = this.scene;
        this.setScene(forced);
        this.pending = null; this.wins = 0;
        if (from !== forced) this.recordSwitch(from, forced, 'forced');
        return;
      }
      const sc = this.scores();
      const now = performance.now();
      const r = pickScene(sc, {
        scene: this.scene, pending: this.pending, wins: this.wins,
        lastSwitchAt: this.lastSwitchAt, now, force
      });
      this.pending = r.pending; this.wins = r.wins;
      if (r.changed) {
        this.lastSwitchAt = now;
        const from = this.scene;
        this.setScene(r.scene);
        this.recordSwitch(from, r.scene, r.reason);
      }
      return r;
    }
    // 記錄場景切換的前後與原因（介面要能說明「為什麼換了場景」）
    recordSwitch(from, to, reason) {
      this.sceneSwitch = {
        from, to,
        at: performance.now(),
        reason,
        text: switchReasonText(reason),
        signals: (this.signals || []).slice(0, 6)
      };
      log('scene switch →', from, '→', to, reason);
    }

    /* ── 主迴圈：量測 → 前饋式 AGC ── */
    tick(now) {
      const c = ctx;
      if (c.state !== 'running') { this.sawCtxDown = true; return; }
      this.syncGain();                                     // 讀回實際套用的增益（漸變進行中）
      if (hostDisabled()) { // 網站被停用：增益歸 1（即時生效，不需重新整理）
        this.gain.gain.setTargetAtTime(1, c.currentTime, 0.05);
        this.g = 0; this.gT = 0; this.gOff = 0; this.lastT = null;
        this.phase = 'calibrating'; this.firstEst = false; this.calStart = performance.now();
        return;
      }
      if (now - this.lastMeta > META_REFRESH) { this.lastMeta = now; this.metaDue = now; } // SPA 站台：定期重讀標題／標籤
      if (this.metaDue && now >= this.metaDue) { this.metaDue = 0; this.refreshMeta(); }

      const sr = c.sampleRate, t = c.currentTime;
      if (this.lastT == null) { this.lastT = t; return; }
      const n = Math.min(Math.round((t - this.lastT) * sr), this.buf.length);
      const bs = Math.round(sr * 0.1);
      if (n < bs) return;
      const nb = Math.floor(n / bs), used = nb * bs;
      this.lastT = t - (n - used) / sr;       // 尾端不足一個區塊的樣本留到下次，分頁被節流也不漏算

      const v = vol(this.el);
      if (v < 0.02) return;
      if (this.v0 == null) {                  // 第一次真的發出聲音 → 基準定案（靜音時不記，避免開聲時爆音）
        this.v0 = Math.max(v, 0.05); this.vC = this.v0;
        this.settleUntil = Math.max(this.settleUntil, now + 1200);
        log('v0 建立於', lin2db(this.v0).toFixed(1), 'dB');
      }
      this.kAn.getFloatTimeDomainData(this.buf);
      this.kAnR.getFloatTimeDomainData(this.bufR);
      const inv = 1 / (v * v);                // 把「使用者音量」從量測中扣掉
      let off = this.buf.length - n;
      for (let b = 0; b < nb; b++) {
        let s = 0;
        for (let i = 0; i < bs; i++) { const x = this.buf[off + i], y = this.bufR[off + i]; s += x * x + y * y; }
        off += bs;
        const ms = (s / bs) * inv;
        this.blocks.push(ms);
        this.histAdd(ms);
      }
      if (this.blocks.length > 100) this.blocks.splice(0, this.blocks.length - 100);

      if (now - this.lastSpec > 500) { this.lastSpec = now; this.sampleSpectrum(); }
      if (now - this.lastEval > 5000) { this.lastEval = now; this.decide(false); }
      this.control(now);
    }

    /* ── 自癒：把「卡住」的元素救回來，但盡量不去動網站的載入狀態 ──
       背景：context 被暫停的期間，網站換了 src，元素就會卡住（實測 readyState 停在 0），
       而且就算 context 恢復，元素也不會自己復活。真正有效的最後手段是 load()，
       但它等於從外部把網站播放器的載入打掉重來（緩衝、進度、它自己的 store 都不知道），
       對 B站 這類自己管理播放狀態的播放器反而可能再造成一次狀態錯亂。
       所以分兩級：
         第 1 級（停滯 ≥3 秒）：只推一下 play()，完全不碰載入狀態。
         第 2 級（再等 6 秒仍不動）：只有元素「真的什麼都沒載入」（readyState 0）才 load()；
                                    有載入但不前進就只記一筆，不亂動網站。 */
    healCheck(now) {
      const el = this.el;
      if (!ctx) return;
      // 元素還在正常前進 → 什麼事都沒有
      if (this.lastCt != null && el.currentTime > this.lastCt + 0.05) {
        this.lastCt = el.currentTime;
        this.stallSince = 0;
        this.healStage = 0; this.healAt = 0;
        this.sawCtxDown = false;
        return;
      }
      this.lastCt = el.currentTime;
      if (!this.stallSince) this.stallSince = now;
      if (ctx.state !== 'running') { this.sawCtxDown = true; return; }  // context 還沒恢復，等它
      if (!ctxDownSince) return;          // context 從沒被暫停過 → 不是這個原因，不亂動網站的元素
      if (!this.playedOnce) return;
      // 停滯的時間點要和 context 被暫停的時間對得上（避免使用者自己暫停影片時被誤判）
      if (this.stallSince < ctxDownSince - 800) return;

      if (this.healStage === 0) {
        if (now - this.stallSince < 3000) return;
        this.healStage = 1; this.healAt = now;
        if (this.wasPlaying && el.paused) { try { el.play().catch(() => {}); } catch {} }
        log('heal: 停滯 3 秒 → 先推一下播放（不動網站的載入狀態）');
        return;
      }
      if (this.healStage === 1) {
        if (now - this.healAt < 6000) return;
        this.healStage = 2;
        if (el.readyState > 0) {
          this.sawCtxDown = true;
          log('heal: 元素有載入但不前進（readyState ' + el.readyState + '）→ 不重設網站的載入');
          return;
        }
        this.reloadTried = true;
        try { el.load(); } catch {}
        if (this.wasPlaying) setTimeout(() => { try { el.play().catch(() => {}); } catch {} }, 400);
        log('heal: 元素完全沒載入（readyState 0）→ el.load() 讓網站那次載入重跑');
      }
    }

    /* ── 整段影片的被動量測（不影響音量，只用來讓下一次更準） ── */
    histAdd(ms) {
      const l = msToLufs(ms);
      if (l <= -70) return;
      this.hist[Math.min(139, Math.floor((l + 70) / 0.5))]++;
      this.histN++;
    }
    fullLufs() {
      return histLufs(this.hist, this.histN);    // 整支影片的響度（至少 30 秒才算數）——算法在 core.js
    }
    finalize() {
      if (this.finalized) return;
      this.finalized = true;
      const C = this.fullLufs();
      // 直播的音量忽大忽小（聊天、進場音效、BGM 輪播），整段直方圖不等於「一支影片的響度」→ 不學
      if (C == null || hostDisabled() || this.isLive) return;
      const host = location.hostname, key = this.vKey, dur = this.vDur, calC = this.calC, useBias = this.useBias;
      updateModel(m => {
        if (calC != null && useBias) {            // 學「這個網站的片頭估計通常偏差多少」
          const sample = clamp(C - calC, -10, 10);
          const b = (m.bias ||= {});
          b[host] = biasUpdate(b[host], sample); // EMA（算法在 core.js）
          const bn = (m.biasN ||= {});           // 樣本數：讓介面看得出這條偏差可不可信
          bn[host] = (bn[host] || 0) + 1;
        }
        if (key && Number.isFinite(dur) && dur >= 60) { // 記住這支影片的完整響度，重看時第 0 秒就到位
          const vm = (m.vm ||= {});
          delete vm[key];
          vm[key] = { c: Math.round(C * 10) / 10, d: Math.round(dur) };
        }
      });
    }
    tryMem() {
      const el = this.el;
      if (el.readyState < 1) return;              // 還沒載入中繼資料，稍後再試
      if (el.duration === Infinity) { this.memC = null; this.memDur = null; this.isLive = true; return; }
      if (!Number.isFinite(el.duration)) return;
      this.isLive = false;
      this.vKey = videoKey(); this.vDur = el.duration;
      const m = model.vm?.[this.vKey];
      this.memC = m && Math.abs(m.d - el.duration) < 2 ? m.c : null;
      this.memDur = this.memC != null ? m.d : null;
      if (this.memC != null) this.control(performance.now());
    }
    afterLock(Cest) {
      // 直播不學習慣基準；手動目標（含目前裝置自己的）也不學
      if (hostDisabled() || this.v0 < 0.05 || this.isLive) return;
      if (targetParts(this.scene).manual) return;
      recordBaseline(Cest + lin2db(this.v0) - (REL[this.scene] || 0));
    }

    // 彈窗的「這支太大聲／太小聲」：0.25 秒的時間常數平順移動，並當作偏好學起來（不動網站自己的音量）
    async nudge(db) {
      if (hostDisabled() || !db) return;
      this.rampTo(this.gT + db, 0.25, true);
      this.lastVolAt = performance.now();
      // 和音量鍵一樣算「同方向連續調整」，彈窗才能累積到建議目標
      const now = performance.now(), dir = Math.sign(db), st = this.volStreak;
      st.n = (st.dir === dir && now - st.at < 120000) ? st.n + 1 : 0;
      st.dir = dir; st.at = now;
      await learn(this.scene, db, st.n);
      this.refreshTarget();
    }

    // 使用者改了目標響度（或學到了新的偏移）：已鎖定的影片平順跟著移動
    retarget() {
      const o = this.O;
      this.refreshTarget();
      const d = this.O - o;
      if (Math.abs(d) > 0.01 && this.phase === 'locked') {
        const C = this.estC != null ? this.estC : this.lastCs;
        if (C != null) this.rampTo(this.gainTargetFor(C), 0.8);
        else this.rampTo(this.gT + d, 0.8);
      }
    }

    // 鎖定後約 30 秒的一次性偏小聲修正（T7）：校準被 ≥2 秒大聲片頭主導時，鎖定估計會偏高、
    // 整片輸出偏小聲。只有中位數比鎖定估計安靜 ≥6 dB、且使用者沒有在鎖定後調過音量（含 nudge）
    // 才把 estC 換成 30 秒直方圖中位數並緩慢補回；calC 保留原值讓 finalize() 仍學得到片頭偏差。
    maybeCorrect(now) {
      if (this.corrected || this.isLive || this.memC != null) return;
      if (this.histN < 300 || this.estC == null) return;      // 約 30 秒有效樣本
      if (now - this.lastVolAt < 3000) return;                // 最近 3 秒使用者沒調音量
      // 鎖定後有沒有調過音量或 nudge：lastVolAt 會在 onVol/nudge 更新，鎖定後才更新代表使用者動過；
      // 另依 TODO 檢查 volStreak.n === 0（首次調整可能仍是 0，所以不能只靠它）。
      if (this.lastVolAt > this.lockedAt || this.volStreak.n !== 0) return;
      const Cm = histMedianLufs(this.hist, this.histN);
      if (Cm == null) return;
      const oldEst = this.estC;
      const diff = Cm - oldEst;
      if (diff > CORRECT_DIFF_DB) return;                     // 只修偏小聲；偏大聲交給護欄
      const before = this.gainTargetFor(oldEst);
      this.corrected = true;
      this.estC = Cm;                                         // calC 不動
      const want = Math.min(this.gainTargetFor(Cm), before + CORRECT_BOOST_MAX);
      this.rampTo(want, CORRECT_TAU);
      log('corrected', `median ${Cm.toFixed(1)} LUFS, est ${oldEst.toFixed(1)} (${diff.toFixed(1)} dB) → gain ${want.toFixed(1)} dB`);
    }

    // 流程：開頭校準（約 3 秒有效音訊）→ 鎖定增益，之後整段不再調整（T7 一次性修正除外）
    control(now) {
      if (this.phase === 'calibrating' && this.memC === undefined) this.tryMem();
      const bias = this.useBias ? (model.bias?.[location.hostname] || 0) : 0;

      // 重看同一支影片：用上次整支量到的響度，從第一秒就調好並鎖定
      if (this.phase === 'calibrating' && this.memC != null) {
        this.useBias = false;
        this.lockScene = this.scene;
        this.lockedAt = now;
        this.rampTo(this.gainTargetFor(this.memC), 0.2, true);
        this.phase = 'locked';
        this.lastCs = this.memC;
        this.calC = this.memC; this.estC = this.memC;
        log('locked from memory', `${this.memC.toFixed(1)} LUFS, gain ${this.gT.toFixed(1)} dB`);
        return;
      }

      if (this.blocks.length < 3) return;
      const calibrating = this.phase === 'calibrating';
      // 校準用有效區塊的中位數（短促片頭音效／爆音不會主導結果）；鎖定後護欄仍用 gatedLufs
      const Cs = calibrating ? medianLufs(this.blocks) : gatedLufs(this.blocks, 30);
      if (Cs == null || Cs < -55) return;          // 靜音片頭：維持起始的 -9 dB，等有聲音再估計
      this.lastCs = Cs;

      if (calibrating) {
        // 第一次估計快一點到位，之後只做小幅緩慢修正（避免來回抽動）。
        // 校準期間內容增益最多只加 CAL_BOOST_MAX dB：片頭淡入或靜音容易被誤估成「內容很小聲」，
        // 若照那個估計猛加音量，真正的內容一進來就會炸耳。網站小音量的補償（−vTerm）不列入上限。
        const vTerm = lin2db(this.v0 ?? Math.max(vol(this.el), 0.05));
        const want = calGain(this.O, Cs + bias, SCENES[this.scene], vTerm, CAL_BOOST_MAX) + this.gOff;
        this.rampTo(want, this.firstEst ? CAL_TAU_FINE : CAL_TAU_FIRST);
        this.firstEst = true;
        // 有效音訊區塊數（-50 LUFS 以上）：純量門檻比較，不產生中間陣列
        let active = 0;
        for (let i = 0; i < this.blocks.length; i++) if (this.blocks[i] > LIVE_MS) active++;
        if (active >= CAL_BLOCKS || (now - this.calStart > CAL_MAX_MS && active >= 10)) {
          this.phase = 'locked';
          this.lockScene = this.scene;
          this.lockedAt = now;
          this.calC = Cs; this.estC = Cs + bias;   // 鎖定時的內容響度估計（之後都用它重算增益）
          this.afterLock(Cs + bias);
          this.rampTo(this.gainTargetFor(this.estC), CAL_LOCK_TAU); // 被 CAL_BOOST_MAX 壓住的補償：平滑補上（升增益本來就慢）
          // 清掉校準期區塊：不然片頭音效／爆音會留在護欄的滾動窗裡造成誤觸；護欄從鎖定後重新累積
          this.blocks = [];
          log('locked', `content ${Cs.toFixed(1)} LUFS (bias ${bias.toFixed(1)}), gain ${this.gT.toFixed(1)} dB`);
        }
        return;
      }

      // 已鎖定：約 30 秒（histN ≥ 300）時的一次性偏小聲修正（每支影片最多一次）
      this.maybeCorrect(now);
      // 已鎖定：增益不再隨音量起伏漂移。護欄：只往下、不往上，且有冷卻時間
      if (settings.guard === false || this.blocks.length < 10) return;
      const vTerm = lin2db(this.v0 ?? Math.max(vol(this.el), 0.05));
      // 護欄看的是「實際輸出比目標大多少」：內容 + 實際增益 + 網站音量 − 目標。
      // 不可再加 bias：鎖定增益已用 estC = calC + bias 計算，加進來會互相抵銷而失準。
      // ① 即時護欄（防炸耳）：短窗約 1 秒就判定，不等 3 秒長窗與 5 秒冷卻
      if (this.blocks.length >= 10 && now - this.guardAt > 1500 && now - this.lastVolAt > 800) {
        const fastCs = gatedLufs(this.blocks, 10);
        if (fastCs != null) {
          const overF = fastCs + this.g + vTerm - this.O;
          if (overF > GUARD_FAST_DB) {
            // 下壓量以「目標增益 gT」計算：漸變中 g 還沒到位，用 g 會少壓
            const overGT = fastCs + this.gT + vTerm - this.O;
            const duck = Math.max(0, Math.min(overGT - 2, 12));
            // 目標增益已在安全位置（例如網站自行改音量後正在補償、g 還沒跟上）→ 不佔用冷卻
            if (duck < 0.05) return;
            this.guardAt = now;
            this.recoverAt = 0;
            this.gOff = clamp(this.gOff - duck, -20, 0);
            this.rampTo(this.gainTargetFor(this.estC != null ? this.estC : fastCs), GUARD_FAST_TAU, true);
            this.guardOver = overF;
            this.guardReason = `突發大聲 ${overF.toFixed(1)} dB，已緊急下壓 ${duck.toFixed(1)} dB`;
            log('fast guard: lowered by', duck.toFixed(1), 'dB');
            return;
          }
        }
      }
      // ② 一般護欄：長窗（3 秒）確認的持續偏大聲
      if (this.blocks.length < 30) return;
      if (now - this.guardAt < 5000 || now - this.lastVolAt < 3000) return;
      const over = Cs + this.g + vTerm - this.O;   // 超出目標多少（與使用者的音量調整無關）
      if (over > GUARD_DB) {
        const overT = Cs + this.gT + vTerm - this.O; // 下壓量以目標增益計算（同上）
        const duck = Math.max(overT - 3, 0);
        if (duck < 0.05) return;                     // 目標增益已安全（同上），不佔用冷卻
        this.guardAt = now;
        this.recoverAt = 0;
        this.gOff = clamp(this.gOff - duck, -20, 0); // 只往下壓，且不會被換場景還原
        const C = this.estC != null ? this.estC : Cs;
        this.rampTo(this.gainTargetFor(C), GUARD_TAU);
        this.guardOver = over;
        this.guardReason = `內容比預期大聲 ${over.toFixed(1)} dB（爆音或突然變響），已下壓 ${duck.toFixed(1)} dB`;
        log('guard: lowered by', duck.toFixed(1), 'dB');
        return;
      }
      // ③ 護欄回補：距上次觸發滿 8 秒、內容也回到鎖定附近時，每秒最多回補 1 dB，
      //    最高回到 0（鎖定當下的增益）——絕不超過鎖定時的增益。
      if (this.gOff < 0) {
        const dtSec = this.recoverAt ? clamp((now - this.recoverAt) / 1000, 0, 1) : 0;
        const drift = Cs - (this.estC != null ? this.estC : Cs);
        const next = guardRecover(this.gOff, { idleMs: now - this.guardAt, drift, dtSec });
        this.recoverAt = now;
        if (next !== this.gOff) {
          const was = this.gOff;
          this.gOff = next;
          const C = this.estC != null ? this.estC : Cs;
          this.rampTo(this.gainTargetFor(C), 1.0);
          log('guard recover:', was.toFixed(1), '→', next.toFixed(1), 'dB');
        }
      }
    }
  }

  /* ───────────── 接管媒體元素 ───────────── */
  const engineOf = new WeakMap();
  const active = new Set();
  const all = new Set();
  let deferred = false;
  let skipReason = null;

  function canHook(el) {
    // EME（DRM）保護的內容（Netflix、Disney+…）經 Web Audio 很可能輸出靜音，而且接管不可逆 → 不接管
    if (el.mediaKeys) return false;
    // 跨來源且沒有 CORS 的媒體，接進 Web Audio 會「整個變靜音」，所以先排除
    if (el.srcObject) return true;
    const src = el.currentSrc || el.src;
    if (!src) return false;
    if (src.startsWith('blob:') || src.startsWith('data:')) return true;
    try { if (new URL(src, location.href).origin === location.origin) return true; } catch {}
    return el.crossOrigin !== null;
  }

  function hostDisabled() {
    const h = location.hostname;
    return (settings.disabledHosts || []).some(d => d && (h === d || h.endsWith('.' + d)));
  }

  // 判斷「現在能不能啟動音訊處理」：
  //  1) 頁面互動過 → 可以；2) 否則實際試一次 resume()：若瀏覽器設為「不需要使用者互動」就會成功
  let probeReported = false;
  function audioReady() {
    if (ctx && ctx.state === 'running') return true;
    return ensureCtxRunning();
  }


  function maybeHook(el) {
    if (engineOf.has(el) || el.paused || el.muted || el.volume === 0) return;
    if (hostDisabled()) return;
    if (!canHook(el)) { skipReason = 'unsupported'; return; }
    // 沒有使用者互動過，AudioContext 無法啟動，接管會變成無聲 → 等到第一次互動
    const ready = audioReady();
    if (ready !== true) {
      ready.then(ok => {
        if (window === top && !probeReported) { probeReported = true; try { chrome.runtime.sendMessage({ type: 'autoplayState', ok }).catch(() => {}); } catch {} }
        if (ok) { if (!engineOf.has(el) && !el.paused) maybeHook(el); }
        else { deferred = true; skipReason = 'gesture'; notifyNeedSetup(); }
      });
      return;
    }
    try {
      const eng = new Engine(el);
      engineOf.set(el, eng);
      active.add(eng);
      all.add(eng);
      skipReason = null;
      resumeCtx();
      log('hooked', el.currentSrc?.slice(0, 80) || '(stream)');
    } catch (e) {
      engineOf.set(el, null); // 已被其他程式接管等狀況，放棄（元素的 MediaElementSource 不可撤銷，重試也沒用）
      // 網站自己的音訊程式先接走了這個元素（例：B站 播放器的響度正規化）→ 讓使用者看得見原因，
      // 不要在彈窗裡顯示成「沒反應」。
      if (e && e.name === 'InvalidStateError') {
        skipReason = 'occupied';
        log('skip: 網站已接管這個媒體元素（occupied）');
      } else {
        log('skip', e && e.message);
      }
    }
  }

  function onMediaEvent(e) {
    const el = e.target;
    if (!(el instanceof HTMLMediaElement)) return;
    resumeCtx();
    const eng = engineOf.get(el);
    if (eng) {
      if (e.type === 'play' && eng.finalized) eng.reset(); // 播完後重播：當成新的一次
      if (e.type === 'play' || e.type === 'playing') { eng.lastT = null; active.add(eng); }
      return;
    }
    if (eng === null) return;
    maybeHook(el);
  }

  const gestureHandler = () => {
    lastGestureAt = performance.now();
    resumeCtx();
    if (deferred) {
      deferred = false;
      // 在手勢裡 resume() 才會成功 → 等 context 真的跑起來再接管媒體元素
      ensureCtxRunning().then(ok => {
        if (ok) document.querySelectorAll('video,audio').forEach(maybeHook);
        else { deferred = true; notifyNeedSetup(); }
      });
    }
  };
  for (const t of ['pointerdown', 'keydown', 'touchend']) {
    window.addEventListener(t, gestureHandler, { capture: true, passive: true });
  }
  // 只更新「使用者剛剛有操作」的時間戳（拖曳滑桿時要持續算使用者操作，不能把它當成網站自己改音量）
  for (const t of ['pointermove', 'keyup', 'wheel']) {
    window.addEventListener(t, () => { lastGestureAt = performance.now(); }, { capture: true, passive: true });
  }

  /* ── 動態出現的元素 + open shadow DOM ── */
  const watched = new WeakSet();
  const queue = new Set();
  let qTimer = 0;
  const enqueue = n => {
    if (n.isConnected === false) return;
    // 祖先已在佇列裡就不必再排（整棵子樹稍後會被 inspect 一次）；新排入的是祖先時，把子孫從佇列移除
    for (const q of queue) if (q === n || q.contains?.(n)) return;
    for (const q of [...queue]) if (n.contains?.(q)) queue.delete(q);
    queue.add(n);
    if (qTimer) return;
    qTimer = setTimeout(() => {
      qTimer = 0;
      const items = [...queue]; queue.clear();
      items.forEach(x => x.isConnected !== false && inspect(x));
    }, 600);
  };
  function watch(root) {
    if (watched.has(root)) return;
    watched.add(root);
    for (const t of ['play', 'playing', 'volumechange']) root.addEventListener(t, onMediaEvent, true);
    new MutationObserver(muts => {
      for (const m of muts) for (const n of m.addedNodes) if (n.nodeType === 1) enqueue(n);
    }).observe(root, { childList: true, subtree: true });
  }
  function adopt(root) { if (!watched.has(root)) { watch(root); inspect(root); } }
  // 一次 querySelectorAll('*') 同時找影音元素與 open shadow root（以前分兩次掃描，DOM 頻繁的頁面成本翻倍）
  function inspect(node) {
    if (node.nodeType === 1) {
      if (node.matches?.('video,audio') && !node.paused) maybeHook(node);
      if (node.shadowRoot) adopt(node.shadowRoot);
    }
    if (!node.querySelectorAll) return;
    for (const x of node.querySelectorAll('*')) {
      if (x.shadowRoot) adopt(x.shadowRoot);
      else if ((x.tagName === 'VIDEO' || x.tagName === 'AUDIO') && !x.paused) maybeHook(x);
    }
  }

  window.addEventListener('pagehide', () => { for (const e of all) e.finalize(); });

  /* ── SPA 站台（B站／YouTube）：換頁不會重新載入文件，用網址變化觸發重讀標題／標籤 ──
     不在隔離世界覆寫 history.pushState／replaceState：內容腳本與頁面各自持有 DOM 包裝，
     這裡的覆寫攔不到頁面自己的呼叫（寫了也沒用，還可能讓 lastUrl 提早更新而跳過重新讀取語意）。
     統一由全域計時器每 150ms 比對 location.href 觸發（見下方 setInterval），延遲最多 150ms。 */
  let lastUrl = location.href;

  /* ── 換片看門狗：SPA 網址換了，但標題與影片還停在上一支（例：B站 換片卡死）──
     只在「影片播放頁 → 另一支影片播放頁」且當時真的有影片在播時啟動，避免導到首頁／訊息等
     非影片頁時誤觸。10 秒內只要出現任何「頁面還活著」的跡象就解除：
       ・標題變了　・出現新的影片來源　・播放器被拿掉　・新播放器已在播
       ・舊影片到截止前還在前進（網站換頁但播放器留著、迷你播放器、或只是網址先變）→ 絕不吵
     只有真的全部沒動靜（舊影片停住／被 emptied、標題與來源都沒換）才提示，且按了才重新整理。
     每分鐘最多一次。 */
  const WD_DELAY = 10000, WD_GAP = 60000;
  const wdSrcs = () => {
    const els = [...document.querySelectorAll('video,audio'), ...[...all].map(e => e.el)];
    return new Set(els.map(m => m.currentSrc || m.src || '').filter(Boolean));
  };
  const wd = { key: null, at: 0, title: '', srcs: null, els: [], sentKey: null, sentAt: -Infinity };
  function wdArm() {
    if (window !== top) return;                  // 提示只在 top frame，子影格不用看門
    const key = pageKey(location.href);
    if (key === wd.key) return;                  // 同一支影片補參數：不是換片
    const playing = [...active].filter(e => e.el.isConnected !== false && !e.el.paused && !e.el.ended);
    wd.key = key; wd.at = 0; wd.els = [];
    if (!playing.length || !isWatchUrl(location.href)) return; // 之前沒在播影音、或不是影片頁 → 不看門
    wd.at = performance.now();
    wd.title = document.title;
    wd.srcs = wdSrcs();
    wd.els = playing.map(e => ({ el: e.el, ct: e.el.currentTime, last: 0 })); // last：最後一次看到前進的時間
  }
  function wdCheck(now) {
    if (!wd.at) return;
    if (!isWatchUrl(location.href)) { wd.at = 0; return; }               // 不是播放頁 → 不是換片卡住
    if (document.title !== wd.title) { wd.at = 0; return; }              // 標題換了 → 頁面有在動
    for (const s of wdSrcs()) if (!wd.srcs.has(s)) { wd.at = 0; return; } // 新影片來源出現 → 正常換片
    if ([...active].some(e => !wd.els.some(x => x.el === e.el) && !e.el.paused && !e.el.ended && e.el.isConnected !== false)) { wd.at = 0; return; } // 新播放器已在播 → 正常換片
    if (![...all].some(e => e.el.isConnected !== false)) { wd.at = 0; return; } // 播放器被拿掉（換到沒影音的頁）
    // 記錄舊影片是否還在前進（不立刻解除，等 10 秒到再判定：
    // 截止前還在持續前進 → 播放器活得好好的（網址先變、內容稍後才換，或播放器留在原位），不要吵）
    for (const x of wd.els) {
      if (x.el.isConnected === false) continue;
      if (!x.el.paused && x.el.currentTime > x.ct + 0.2) { x.ct = x.el.currentTime; x.last = now; }
    }
    if (now - wd.at < WD_DELAY) return;
    wd.at = 0;
    if (wd.els.some(x => x.last && now - x.last < 1500)) return;         // 舊影片到現在還在前進 → 沒卡住
    if (wd.sentKey === wd.key || now - wd.sentAt < WD_GAP) return;
    wd.sentKey = wd.key; wd.sentAt = now;
    log('watchdog: 網址換了但頁面沒有換（' + wd.key + '）');
    showWatchdogToast();
  }
  function showWatchdogToast() {
    if (window !== top || document.getElementById('__autoLoudnessWd')) return;
    const host = document.createElement('div');
    host.id = '__autoLoudnessWd';
    host.style.cssText = 'all:initial;position:fixed;right:16px;bottom:16px;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'closed' });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(`
      .box{box-sizing:border-box;width:300px;padding:14px 16px;border-radius:12px;background:#1f2430;color:#f4f6fb;
           font:13px/1.5 system-ui,"Noto Sans TC",sans-serif;box-shadow:0 8px 28px rgba(0,0,0,.35)}
      b{display:block;font-size:14px;margin-bottom:4px}
      p{margin:0 0 10px;color:#c9cfdd}
      .row{display:flex;gap:6px;flex-wrap:wrap}
      button{font:inherit;font-size:12px;border-radius:7px;border:1px solid #3a4153;background:transparent;color:inherit;padding:6px 10px;cursor:pointer}
      button.primary{background:#2f7cf6;border-color:#2f7cf6;color:#fff}
    `);
    root.adoptedStyleSheets = [sheet];
    const el = (tag, props = {}, ...kids) => { const n = document.createElement(tag); Object.assign(n, props); n.append(...kids); return n; };
    const close = () => host.remove();
    root.append(el('div', { className: 'box' },
      el('b', { textContent: '頁面好像沒有換過去' }),
      el('p', { textContent: '網址變了，但標題和影片還停在上一支 — 播放器可能卡住了。重新整理通常就會恢復。' }),
      el('div', { className: 'row' },
        el('button', { className: 'primary', textContent: '重新整理', onclick: () => { close(); location.reload(); } }),
        el('button', { textContent: '先不要', onclick: close }))));
    (document.body || document.documentElement).append(host);
    setTimeout(close, 25000);
  }

  /* ── 全域計時器 ── */
  // 效能計數：每個引擎每 tick 的處理時間（診斷橋與 __ALD() 會顯示），用來看實際成本再優化
  const perf = { n: 0, ms: 0, max: 0, since: performance.now() };
  setInterval(() => {
    if (!ctx || !alive()) return;
    const now = performance.now();
    if (location.href !== lastUrl) {            // 換頁了：重新讀一次頁面語意
      lastUrl = location.href;
      wdArm();
      for (const e of active) e.metaDue = now;
    }
    try { wdCheck(now); } catch (err) { log('watchdog error', err); }
    if (ctx && ctx.state !== 'running' && all.size) resumeCtx();   // 持續重試把 context 拉回來
    for (const e of active) {
      if (e.el.paused || e.el.ended) { active.delete(e); continue; }
      const t0 = performance.now();
      try { e.tick(now); } catch (err) { log('tick error', err); }
      const dt = performance.now() - t0;
      perf.n++; perf.ms += dt; if (dt > perf.max) perf.max = dt;
      if (perf.n >= 200) { perf.n >>= 1; perf.ms /= 2; perf.max *= 0.9; } // 只保留近期趨勢，避免越積越大
    }
    // 自癒檢查要掃「所有」引擎：影片一停住，引擎就會被移出 active，但卡住的元素還在
    for (const e of all) {
      if (e.el.isConnected === false) { all.delete(e); continue; }
      try { e.healCheck(now); } catch (err) { log('heal error', err); }
    }
  }, 150);

  /* ── 權限／設定引導：回報瀏覽器是否允許自動啟動音訊，並在需要時溫和提醒 ── */
  let needNotified = false;
  function notifyNeedSetup() {
    if (needNotified || !alive()) return;
    needNotified = true;
    try { chrome.runtime.sendMessage({ type: 'needSetup' }).catch(() => {}); } catch {}
  }

  async function probeAutoplay() {
    const c = getCtx();
    try { await Promise.race([c.resume(), new Promise(r => setTimeout(r, 400))]); } catch {}
    return c.state === 'running';
  }

  // 回報「不點擊能否啟動音訊」。Chrome 沒有偵測 API，所以：
  //  - 使用者按「立即檢測」(setup.force) 時，這裡實際試一次
  //  - 平常由 audioReady() 在影片真的需要時順便回報
  async function reportAutoplay() {
    try {
      if (window !== top || !alive()) return;
      if (navigator.userActivation?.hasBeenActive) return;
      const { setup = {} } = await chrome.storage.local.get('setup');
      if (!setup.force) return;
      const ok = await probeAutoplay();
      chrome.runtime.sendMessage({ type: 'autoplayState', ok }).catch(() => {});
    } catch {}
  }

  function showSetupToast() {
    if (window !== top || document.getElementById('__autoLoudnessToast')) return;
    const host = document.createElement('div');
    host.id = '__autoLoudnessToast';
    host.style.cssText = 'all:initial;position:fixed;right:16px;bottom:16px;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'closed' });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(`
      .box{box-sizing:border-box;width:300px;padding:14px 16px;border-radius:12px;background:#1f2430;color:#f4f6fb;
           font:13px/1.5 system-ui,"Noto Sans TC",sans-serif;box-shadow:0 8px 28px rgba(0,0,0,.35)}
      b{display:block;font-size:14px;margin-bottom:4px}
      p{margin:0 0 10px;color:#c9cfdd}
      .row{display:flex;gap:6px;flex-wrap:wrap}
      button{font:inherit;font-size:12px;border-radius:7px;border:1px solid #3a4153;background:transparent;color:inherit;padding:6px 10px;cursor:pointer}
      button.primary{background:#2f7cf6;border-color:#2f7cf6;color:#fff}
    `);
    root.adoptedStyleSheets = [sheet];
    const el = (tag, props = {}, ...kids) => { const n = document.createElement(tag); Object.assign(n, props); n.append(...kids); return n; };
    const close = () => host.remove();
    const send = m => { try { chrome.runtime.sendMessage(m).catch(() => {}); } catch {} };
    root.append(el('div', { className: 'box' },
      el('b', { textContent: '🔊 Auto Loudness 還差一步' }),
      el('p', { textContent: 'Chrome 預設要你先點一下頁面，我才能幫你調音量。花 30 秒設定一次，以後影片一開始就自動處理。' }),
      el('div', { className: 'row' },
        el('button', { className: 'primary', textContent: '30 秒完成設定', onclick: () => { send({ type: 'openSetup', step: 'autoplay' }); close(); } }),
        el('button', { textContent: '先不要', onclick: close }),
        el('button', { textContent: '不再提醒', onclick: () => { send({ type: 'dismissSetup' }); close(); } }))));
    (document.body || document.documentElement).append(host);
    setTimeout(close, 15000);
  }
  try {
    chrome.runtime.onMessage.addListener(msg => { if (msg?.type === 'showSetupToast') showSetupToast(); });
  } catch {}

  /* ───────────── 輸出裝置（喇叭／耳機） ─────────────
     瀏覽器不提供「現在輸出到哪個裝置」的資訊，能自動得知的只有「裝置有變動」（devicechange：
     插拔耳機、接上藍芽、外接喇叭…）。偵測到時如果這頁正在播，就跳一個一鍵確認；選了就存
     settings.device.cur，目標與學習資料由 core.js 的 device 系列分開記住。
     不要求麥克風權限，也不讀裝置名稱。 */
  let deviceChangedAt = 0;   // 最近一次 devicechange 的時間（wall clock，供彈窗比對是否已確認）
  let devToastAt = 0;
  async function setDevicePref(patch) {
    try {
      const r = await chrome.storage.local.get('settings');
      const s = r.settings || {};
      s.device = { ...(s.device || {}), ...patch };
      await chrome.storage.local.set({ settings: s });
    } catch {}
  }
  const setDevice = key => (DEVICES[key] ? setDevicePref({ cur: key, at: Date.now() }) : Promise.resolve());

  function showDeviceToast() {
    if (document.getElementById('__autoLoudnessDev')) return;
    const host = document.createElement('div');
    host.id = '__autoLoudnessDev';
    host.style.cssText = 'all:initial;position:fixed;right:16px;bottom:16px;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'closed' });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(`
      .box{box-sizing:border-box;width:308px;padding:14px 16px;border-radius:12px;background:#1f2430;color:#f4f6fb;
           font:13px/1.5 system-ui,"Noto Sans TC",sans-serif;box-shadow:0 8px 28px rgba(0,0,0,.35)}
      b{display:block;font-size:14px;margin-bottom:4px}
      p{margin:0 0 10px;color:#c9cfdd}
      .row{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
      button{font:inherit;font-size:12px;border-radius:7px;border:1px solid #3a4153;background:transparent;color:inherit;padding:6px 10px;cursor:pointer}
      button[aria-pressed="true"]{background:#2f7cf6;border-color:#2f7cf6;color:#fff}
      button.link{border:0;padding:6px 4px;color:#9aa4b8;text-decoration:underline}
    `);
    root.adoptedStyleSheets = [sheet];
    const el = (tag, props = {}, ...kids) => { const n = document.createElement(tag); Object.assign(n, props); n.append(...kids); return n; };
    const close = () => host.remove();
    const pick = key => { setDevice(key); close(); };
    const buttons = DEVICE_KEYS.filter(k => k !== 'default').map(k =>
      el('button', {
        textContent: (k === 'headphone' ? '🎧 ' : '🔈 ') + DEVICES[k].label,
        'aria-pressed': String(k === devKey()),
        onclick: () => pick(k)
      }));
    root.append(el('div', { className: 'box' },
      el('b', { textContent: '輸出裝置好像變了' }),
      el('p', { textContent: '現在用什麼聽？耳機和喇叭的舒適音量會分開記住。' }),
      el('div', { className: 'row' },
        ...buttons,
        el('button', { textContent: '先不用', onclick: close }),
        el('button', { className: 'link', textContent: '不再提醒', onclick: () => { setDevicePref({ prompt: false }); close(); } }))));
    (document.body || document.documentElement).append(host);
    setTimeout(close, 20000);
  }

  function watchDevices() {
    try {
      const md = navigator.mediaDevices;
      if (!md || typeof md.addEventListener !== 'function') return;
      md.addEventListener('devicechange', () => {
        deviceChangedAt = Date.now();
        if (settings.device?.prompt === false) return;
        const now = performance.now();
        if (now - devToastAt < 30000) return;                       // 30 秒內不重複跳
        if (![...active].some(e => !e.el.paused && !e.el.ended)) return; // 只有正在播的頁面才打擾
        devToastAt = now;
        showDeviceToast();
      });
    } catch {}
  }

  /* ── 彈窗用的狀態查詢與快速回饋（所有 frame 都可能回應，但依優先序延遲：正在播 > 接管失敗 > 暫停 > 沒影音） ── */
  try {
    chrome.runtime.onMessage.addListener((msg, _s, send) => {
      if (msg?.type !== 'status' && msg?.type !== 'nudge') return;
      let e = null;
      for (const x of active) if (!x.el.paused) { e = x; break; }
      if (msg.type === 'nudge') {
        if (!e) return;
        e.nudge(clamp(Number(msg.db) || 0, -6, 6)).then(() => {
          e.syncGain();                       // 讀回當下的實際增益，讓彈窗能接著動畫
          send({
            ok: true,
            gain: e.g,                        // 目前實際套用的增益 (dB)
            gainTarget: e.gT,                 // 目標增益 (dB)：漸變會往這裡走
            norm: e.g + lin2db(e.vC),         // 校正量（與 status 同一語意）
            outputLufs: e.outputLufs(),       // 使用者實際聽到的響度 (LUFS)
            ramping: Math.abs(e.gT - e.g) > 0.05,
            target: e.O,                      // 目標響度 (LUFS)
            scene: e.scene
          });
        });
        return true; // 非同步回應
      }
      if (e) {
        const dm = devModel();                      // 目前裝置的學習資料（未指定時＝共用）
        const host = location.hostname, b = dm.base?.[host];
        const tp = targetParts(e.scene);
        const parts = e.offsets || tp.offsets;
        const sc = sceneScores({ meta: e.meta, features: e.features() }).scores; // 原始分數（不含使用者固定／LLM 加權）
        const rank = Object.entries(sc).sort((a, b) => b[1] - a[1]);
        const confidence = rank.length > 1 ? rank[0][1] - rank[1][1] : 0;
        const forced = settings.siteScene?.[host];
        const activeBlocks = e.blocks.filter(m => msToLufs(m) > -50).length;
        send({
          // ── 既有欄位（語意不變） ──
          scene: e.scene, target: e.O, lufs: e.lastCs, norm: e.g + lin2db(e.vC),
          locked: e.phase === 'locked', fromMemory: e.memC != null, disabled: hostDisabled(),
          base: Core.baseFor(dm, host), baseN: b?.xs?.length || 0, baseFrozen: !!b?.frozen, manual: tp.manual,
          targetBase: tp.base,            // 目標算式實際用的基準（手動模式是使用者指定的值，自動模式＝習慣基準）
          // ── 新增欄位（additive，供介面顯示「學到什麼、進行到哪」） ──
          gain: e.g,                      // 目前實際套用的增益 (dB)
          gainTarget: e.gT,               // 目標增益 (dB)：漸變會往這裡走
          ramping: Math.abs(e.gT - e.g) > 0.05, // 是否正在漸變
          offsets: parts,                 // 各層學到的偏移 {g,s,p,h,hs,total}
          rel: tp.rel,                    // 場景修正 dB（手動模式可被 settings.target.rel 覆蓋）
          learnN: dm.n || 0,              // 累計學到的調整次數（這個裝置的）
          device: devKey(),               // 目前指定的輸出裝置：default／speaker／headphone
          deviceChangedAt: deviceChangedAt || 0, // 這個 frame 最近一次偵測到輸出裝置變動的時間
          learnOn: settings.learn !== false,
          calProgress: e.phase === 'locked' ? 1 : clamp(activeBlocks / CAL_BLOCKS, 0, 1), // 校準進度 0..1
          calBlocks: activeBlocks,        // 已累積的有效音訊區塊數
          baseProgress: clamp((b?.xs?.length || 0) / 6, 0, 1), // 習慣基準的觀察進度 0..1
          sceneConfidence: confidence,     // 目前場景與第二名的分差
          sceneScores: sc,                // 各場景分數
          sceneSource: forced ? 'forced' : (e.llmScene ? 'llm' : 'auto'),
          sceneSignals: e.signals || [],  // 判斷依據（網域／文字／時長／音訊…）
          guard: {
            enabled: settings.guard !== false,
            cooldownMs: Math.max(0, 5000 - (performance.now() - (e.guardAt || 0))),
            lastAt: e.guardAt || null,
            offset: e.gOff || 0,          // 護欄累計下壓量（只往下）
            reason: e.guardReason || null, // 護欄觸發的原因（中文說明，例：因為爆音所以下壓）
            over: e.guardOver || 0         // 觸發時超出目標多少 dB
          },
          bias: model.bias?.[host] || 0,  // 這個網站的片頭估計偏差
          biasN: model.biasN?.[host] || 0, // 片頭偏差的樣本數（累積了幾支影片）
          biasConfidence: biasConfidence(model.biasN?.[host] || 0, model.bias?.[host] || 0), // 0..1 信賴度
          volStreak: e.volStreak?.n || 0, // 同方向連續調整次數
          volStreakDir: e.volStreak?.n ? (e.volStreak.dir || 0) : 0, // 方向：+1 太小聲（調大）、-1 太大聲（調小）
          speed: e.el.playbackRate,       // 播放速率（倍速播放時可提示）
          outputLufs: e.outputLufs(),    // 使用者實際聽到的響度 (LUFS)
          memKey: e.memC != null ? e.vKey : null, // 命中的影片記憶 key
          memLufs: e.memC ?? null,        // 記住的那支影片的整片響度
          memDuration: e.memDur ?? null,  // 記住的那支影片的長度（秒）
          sceneSwitch: e.sceneSwitch || null, // 最近一次場景切換 {from,to,at,reason,text,signals}
          diag: {                                   // 新增（additive）：音訊處理健康度
            ctx: ctx ? ctx.state : 'none',          // AudioContext 是否真的在跑
            engines: all.size,                      // 已接管的媒體元素數
            stalled: [...all].some(x => x.sawCtxDown || x.reloadTried) // 有沒有卡住／自癒過
          }
        });
      } else if (skipReason) {
        setTimeout(() => send({ skip: skipReason }), 60); return true;
      } else {
        // 沒有正在播的引擎 → 說清楚是哪一種「沒生效」，彈窗才不會只顯示「待播放」
        // Chrome 的 tabs.sendMessage 只會回傳「最先回應的 frame」，而分頁裡常有多個 iframe（廣告、留言…）。
        // 若各 frame 都立刻回 nomedia，彈窗每次輪詢就會在「已鎖定」與「這個頁面沒有影音」之間亂跳。
        // 所以用延遲分優先序：正在播的（上面）立刻回 > 接管失敗 60ms > 有影音但暫停 140ms > 沒有影音 260ms。
        const live = [...all].some(x => x.el.isConnected !== false && !x.el.ended) || !!document.querySelector('video,audio');
        setTimeout(() => send({ skip: live ? 'paused' : 'nomedia' }), live ? 140 : 260);
        return true;
      }
    });
  } catch {}

  /* ── 診斷（除錯用） ──
     在任一分頁的 Console 打 __ALD() 就能看到目前的音訊處理狀態（context 是否 running、
     每個媒體元素的階段與增益、有沒有卡住）。設定裡把 diag 開啟後，狀態會定期寫進 Console。 */
  function diagSnapshot() {
    return {
      t: Math.round(performance.now()),
      host: location.hostname,
      device: devKey(),
      ctx: ctx ? ctx.state : 'none',
      ctxDownMs: ctxDownSince ? Math.round(performance.now() - ctxDownSince) : 0,
      deferred, skipReason,
      watchdog: { armed: !!wd.at, key: wd.key, sentAt: Number.isFinite(wd.sentAt) ? Math.round(wd.sentAt) : null },
      // 效能：每 tick 平均／最大處理時間（毫秒）、累計 tick 數（只保留近期趨勢）
      perf: { ticks: perf.n, avgMs: +(perf.ms / Math.max(perf.n, 1)).toFixed(3), maxMs: +perf.max.toFixed(2) },
      engines: [...all].map(e => ({
        src: (e.el.currentSrc || e.el.src || '').slice(0, 50),
        phase: e.phase, scene: e.scene,
        gain: +e.g.toFixed(2), gainTarget: +e.gT.toFixed(2), guardOff: +e.gOff.toFixed(2),
        // 網站音量：v0＝這支影片第一次真的有聲音時的基準、vol＝目前值（都換成 dB，0 dB＝音量 1）
        v0dB: e.v0 == null ? null : +lin2db(e.v0).toFixed(1),
        volDb: +lin2db(Math.max(vol(e.el), 0.001)).toFixed(1),
        volume: +e.el.volume.toFixed(3), muted: e.el.muted,
        blocks: e.blocks.length,
        contentLufs: e.lastCs == null ? null : +e.lastCs.toFixed(1),
        estLufs: e.estC == null ? null : +e.estC.toFixed(1),
        targetLufs: +e.O.toFixed(1),
        outputLufs: e.outputLufs() == null ? null : +e.outputLufs().toFixed(1),
        played: e.playedOnce, stallMs: e.stallSince ? Math.round(performance.now() - e.stallSince) : 0,
        paused: e.el.paused, rs: e.el.readyState
      }))
    };
  }
  globalThis.__ALD = diagSnapshot;

  /* 跨世界診斷橋：content.js 的 Console 屬於隔離世界，自動化工具／外部腳本看不到。
     在網址加上 #ald-debug，然後在頁面 main world 送出
       window.postMessage({ type: 'ald-status-probe' }, '*')
     就會收到 { type: 'ald-status', ...狀態 }。沒加 #ald-debug 時完全不回應（避免一般網站讀取）。 */
  window.addEventListener('message', e => {
    if (e.source !== window || !e.data || e.data.type !== 'ald-status-probe') return;
    if (!String(location.hash).includes('ald-debug')) return;
    try { window.postMessage({ type: 'ald-status', ...diagSnapshot() }, '*'); } catch {}
  });

  /* ── 啟動 ── */
  loadState().then(() => {
    reportAutoplay();
    watchDevices();
    watch(document);
    const first = () => { inspect(document); setTimeout(() => inspect(document), 3500); };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', first, { once: true });
    else first();
  });
})();
