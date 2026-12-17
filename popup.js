/* Auto Loudness — 工具列彈窗
   狀態 → 大按鈕 → 網站開關 → 次要控制 → 學習進度。
   數字全部來自 content.js 的 status 回應（既有欄位＋新增欄位）或 chrome.storage.local。 */
(function () {
  'use strict';
  const { $, $$, el, isNum, clamp, fmt, signed, storeGet, storeSet, setPill, setDot, toneFor,
          setBar, paintRuler, paintGain } = window.AL;

  const SCENE_LABEL = { speech: '人聲／教學', music: '音樂', action: '遊戲／動作', short: '短影音' };
  const SCENE_SOURCE = { auto: '自動辨識', forced: '你已固定', llm: 'LLM 判斷' };
  const SKIP_TITLE = {
    unsupported: '未接管（來源不支援）',
    gesture: '需要先點一下頁面',
    occupied: '網站自己接管了音訊',
    paused: '有影音，但還沒播放',
    nomedia: '這個頁面沒有影音'
  };
  const SKIP_TEXT = {
    unsupported: '這個影片來源是跨網域且未授權，接進音訊處理會變成靜音，所以略過不處理。',
    gesture: 'Chrome 預設要先點一下頁面才能開始處理音訊。花 30 秒設定一次，以後就全自動。',
    occupied: '網站自己的音訊程式（例如 B站 內建的響度正規化）先接走了這個播放器（或與它同時初始化），這支影片無法套用本擴充。重新整理本頁會再試一次，通常就能取得優先權。',
    paused: '播放器已被接管，但影片目前是暫停的。按播放後就會開始校準音量（約 3 秒）。',
    nomedia: '這個頁面目前找不到可以處理的影音；開始播放後會自動接管。若剛安裝或剛更新擴充功能，請先重新整理本分頁。'
  };
  const COMFORT = [-26, -18];          // 舒適區（LUFS）
  const RULER = { min: -40, max: -6 };
  const GAIN = { min: -20, max: 12 };
  const RELEASE_PAGE = 'https://github.com/Sid-1996/auto-loudness/releases';
  const period = () => { const h = new Date().getHours(); return h >= 23 || h < 7 ? 'night' : 'day'; };
  const openTab = url => {
    if (window.AL.C) chrome.tabs.create({ url });
    else window.open(url, '_blank');
  };

  let tab = null, host = '', settings = {}, model = {}, resetArmed = false;

  /* ── 設定讀寫（讀最新再改，避免覆蓋別頁剛存的內容）── */
  async function getSettings() {
    const s = (await storeGet('settings')).settings;
    settings = { disabledHosts: [], siteScene: {}, guard: true, learn: true, ...(s || {}) };
    settings.siteScene ||= {};
    settings.disabledHosts ||= [];
    return settings;
  }
  async function saveSettings(mutator) {
    await getSettings();
    mutator(settings);
    await storeSet({ settings });
  }
  const isDisabled = () => settings.disabledHosts.includes(host);

  /* ── 控制項 ── */
  function renderControls() {
    $('enable').checked = !isDisabled();
    $('guard').checked = settings.guard !== false;
    $$('.card, details.more').forEach(elx => {
      if (elx.querySelector('.t-label') || elx.id === 'more') elx.classList.toggle('disabled-area', isDisabled());
    });
    const cur = settings.siteScene[host] || 'auto';
    $$('.seg button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.scene === cur)));
    $('sceneHint').textContent = cur === 'auto' ? '自動辨識' : '已固定：' + SCENE_LABEL[cur];
    $('moreNote').textContent = '場景：' + (cur === 'auto' ? '自動' : SCENE_LABEL[cur]) + '　護欄：' + (settings.guard !== false ? '開' : '關');
    renderDevice();
  }

  /* ── 輸出裝置（耳機／喇叭） ── */
  function deviceModelView() {
    const C = window.ALCore;
    return C?.modelForDevice ? C.modelForDevice(model, C.deviceOf(settings)) : (model || {});
  }
  function renderDevice(res) {
    const C = window.ALCore;
    const dev = C?.deviceOf ? C.deviceOf(settings) : 'default';
    $$('#devSeg button').forEach(b => {
      const on = b.dataset.dev === dev;
      b.setAttribute('aria-pressed', String(on));
      b.setAttribute('aria-label', (b.textContent || '').trim() + (on ? '（目前）' : ''));
    });
    const changed = !!(res && isNum(res.deviceChangedAt) && res.deviceChangedAt > (settings.device?.at || 0));
    const d = C?.DEVICES?.[dev];
    $('devNote').textContent = changed
      ? '偵測到輸出裝置剛變動 — 現在是哪一個？點一下就會切換並分開記住。'
      : dev === 'default'
        ? '尚未指定（共用同一份目標與學習）。耳機、喇叭分別點一次就會各記各的；再點一次亮著的按鈕可取消指定。'
        : '目前：' + (d?.label || dev) + '（' + (d?.note || '') + '）。兩者各自的目標與學習互不影響；再點一次可取消指定。';
  }

  /* ── 學習觀察進度 ── */
  function srcBar(v) {
    const pctv = clamp(v / 4, -1, 1) * 50;        // 每層 ±4 dB 對應半幅
    const w = Math.max(Math.abs(pctv), 1.5);      // 太小的值也要看得見
    const style = { top: '3px', height: '6px' };
    if (pctv >= 0) { style.left = '50%'; style.width = w + '%'; }
    else { style.left = (50 - w) + '%'; style.width = w + '%'; }
    return el('div', { class: 'f ' + (pctv > 0.05 ? 'f--cold' : pctv < -0.05 ? 'f--hot' : ''), style });
  }
  function renderLearned(scene, res) {
    const m = deviceModelView();
    const b = (m.base || {})[host] || {};
    const sc = scene || 'speech';
    const off = (res && res.offsets) || null;
    const rows = off
      ? [['全站', off.g || 0], ['場景', off.s || 0], [period() === 'night' ? '深夜' : '白天', off.p || 0],
         ['此網站', off.h || 0], ['網站×場景', off.hs || 0]]
      : [['全站', m.g || 0], ['場景', (m.s || {})[sc] || 0], [period() === 'night' ? '深夜' : '白天', (m.p || {})[period()] || 0],
         ['此網站', (m.h || {})[host] || 0], ['網站×場景', (m.hs || {})[host + '|' + sc] || 0]];
    const total = off && isNum(off.total) ? off.total : rows.reduce((s2, r) => s2 + r[1], 0);

    const list = $('srcList');
    list.textContent = '';
    for (const [name, v] of rows) {
      list.append(el('div', { class: 'src' },
        el('div', { class: 's-name', text: name }),
        el('div', { class: 'src-bar' }, el('div', { class: 't' }), srcBar(v)),
        el('div', { class: 's-val', text: signed(v) + ' dB' })));
    }
    $('offTotal').textContent = signed(total) + ' dB';

    // 習慣基準觀察進度：以「建立基準需要 3 支影片」為里程碑
    const n = b.xs ? b.xs.length : (res?.baseN || 0);
    setBar($('baseBar'), n, 3, n >= 3 ? 'ok' : 'cold');
    $('baseProgText').textContent = n + '/3';
    const stillWatching = isNum(res?.baseProgress) && res.baseProgress < 1;
    $('baseNote').textContent = n >= 3
      ? (b.frozen ? '你的習慣已定案（第一次手動調整後固定）。'
        : '已建立你的習慣基準' + (stillWatching ? '，仍在持續觀察你的習慣。' : '。'))
      : '再看 ' + (3 - n) + ' 支影片就能建立你的習慣基準。';
    setPill($('learnPill'), n >= 3 ? 'ok' : 'idle', n >= 3 ? '基準已建立' : '觀察中');

    const learnN = isNum(res?.learnN) ? res.learnN : (m.n || 0);
    const vmCount = Object.keys(m.vm || {}).filter(k => k.startsWith(host)).length;
    const bias = isNum(res?.bias) ? res.bias : (m.bias || {})[host];
    const curTarget = window.ALCore?.targetForDevice
      ? window.ALCore.targetForDevice(settings, window.ALCore.deviceOf(settings))
      : settings.target;
    const chips = [
      ['已學到', learnN + ' 次'],
      ['影片記憶', vmCount + ' 支'],
      ['片頭偏移', isNum(bias) ? signed(bias) + ' dB' : '–'],
      ['目標來源', curTarget?.mode === 'manual' ? '手動設定' : '依習慣推算']
    ];
    const box = $('learnChips');
    box.textContent = '';
    for (const [k, v] of chips) box.append(el('span', { class: 'chip' }, k + ' ', el('b', { text: v })));

    const learnOn = res && res.learnOn === false ? false : settings.learn !== false;
    const streak = res?.volStreak || 0;
    $('learnNote').textContent = (learnOn ? '' : '學習已關閉：目前的偏移不會再變動。') +
      (streak > 1 ? '（你剛剛連續往同一方向調整 ' + streak + ' 次）' : '');
  }

  /* ── 新版本提醒（只提醒，不下載、不自動更新） ── */
  function updateIsNew(u) {
    if (!u?.latest || u.skipped === u.latest || !window.AL.C) return false;
    const isNewer = window.ALCore?.isNewerVersion;
    return typeof isNewer === 'function'
      ? isNewer(u.latest, chrome.runtime.getManifest().version)
      : !!u.newer;
  }

  function renderUpdate(u) {
    const show = updateIsNew(u);
    $('updateCard').hidden = !show;
    if (!show) return;
    const cur = chrome.runtime.getManifest().version;
    $('updateVer').textContent = 'v' + String(u.latest).replace(/^v/i, '');
    $('updateNote').textContent = '目前 v' + cur + '。不會自動更新或下載，請自行到 Release 頁面取得新版。';
    $('updateOpen').dataset.url = u.url || RELEASE_PAGE;
  }

  async function refreshUpdate() {
    if (!window.AL.C) return;
    renderUpdate((await storeGet('update')).update || {});
    try {
      const r = await chrome.runtime.sendMessage({ type: 'checkUpdate' });
      if (r) renderUpdate(r);
    } catch {}
  }

  /* ── 狀態列 ── */
  function setState(kind, text, hint = '', pillTone = '', pillText = '') {
    setDot($('dot'), kind);
    $('state').textContent = text;
    $('hint').textContent = hint;
    setPill($('statePill'), pillTone || kind || 'idle', pillText);
    $('live').hidden = kind !== 'ok';
    $('down').disabled = $('up').disabled = kind !== 'ok';
  }

  /* ── 輪詢 status ── */
  async function poll() {
    if (!window.AL.C) { renderPreview(); return; }
    const { setup = {} } = await storeGet('setup');
    const needSetup = setup.autoplay === false && !setup.dismissed;
    $('fixAuto').hidden = !needSetup;
    if (isDisabled()) {
      $('suggest').hidden = true;
      setState('', '此網站已停用', '音量維持原樣，不做任何調整。', 'idle', '停用中');
      return;
    }

    let res;
    try { res = await chrome.tabs.sendMessage(tab.id, { type: 'status' }); } catch { res = undefined; }
    if (!res) {
      $('suggest').hidden = true;
      setState('', '尚未偵測到影音', '開始播放後會自動接管；若剛安裝，請先重新整理此分頁。', 'idle', '待播放');
      return;
    }
    if (res.skip) {
      $('suggest').hidden = true;
      const k = res.skip;
      const warn = k === 'occupied' || k === 'gesture' || k === 'unsupported';
      setState(warn ? 'warn' : '', SKIP_TITLE[k] || '尚未接管', SKIP_TEXT[k] || '', warn ? 'warn' : 'idle', warn ? '未接管' : '待播放');
      if (k === 'gesture') $('fixAuto').hidden = false;
      return;
    }
    renderStatus(res);
  }

  /* ── 畫出目前狀態 ── */
  function renderStatus(res) {
    const scene = res.scene || 'speech';
    const target = isNum(res.target) ? res.target : NaN;
    const lufs = isNum(res.lufs) ? res.lufs : NaN;
    const gain = isNum(res.gain) ? res.gain : (isNum(res.norm) ? res.norm : NaN);
    const norm = isNum(res.norm) ? res.norm : NaN;
    const locked = !!res.locked;

    setState('ok', locked ? (res.fromMemory ? '已鎖定（記得這支影片）' : '已校準，音量已鎖定') : '校準中…（約 3 秒）',
      '', locked ? 'ok' : 'warn', locked ? '已鎖定' : '校準中');

    // 校準進度條
    $('calBox').hidden = locked;
    if (!locked && isNum(res.calProgress)) {
      setBar($('calBar'), res.calProgress * 100, 100, 'cold');
      $('calText').textContent = Math.round(res.calProgress * 100) + '%';
    }

    $('scene').textContent = SCENE_LABEL[scene] || scene;
    $('sceneSrc').textContent = SCENE_SOURCE[res.sceneSource] || '自動辨識';
    $('target').innerHTML = (isNum(target) ? fmt(target) : '–') + '<small>LUFS</small>';
    $('lufs').innerHTML = (isNum(lufs) ? fmt(lufs) + ' LUFS' : '量測中…');
    $('gainVal').innerHTML = (isNum(gain) ? signed(gain) : '–') + '<small>dB</small>';

    // 場景把握度與依據
    if (isNum(res.sceneConfidence)) {
      const c = res.sceneConfidence;
      const tone = c >= 0.6 ? 'ok' : c > 0.15 ? 'cold' : 'warn';
      setBar($('confBar'), clamp(c / 1.5, 0, 1) * 100, 100, tone);
      $('confText').textContent = c >= 0.6 ? '明確' : c > 0.15 ? '普通' : '不確定';
    } else { $('confText').textContent = '–'; }
    $('signals').textContent = (res.sceneSignals || []).join('・');

    // 視覺化：目標 vs 原片（偏吵／偏輕一眼看出來）
    const delta = (isNum(lufs) && isNum(target)) ? lufs - target : null;
    const tone = toneFor(delta, 2);
    paintRuler($('ruler'), { min: RULER.min, max: RULER.max, band: COMFORT, target, now: lufs, tone });

    // 增益條：實際套用的增益（負＝壓小＝過熱，正＝拉大＝過冷）
    paintGain($('gain'), { min: GAIN.min, max: GAIN.max, value: gain });
    $('gainText').textContent = isNum(gain)
      ? (gain < -0.05 ? '壓小 ' + Math.abs(gain).toFixed(1) + ' dB'
        : gain > 0.05 ? '拉大 ' + gain.toFixed(1) + ' dB' : '不變')
      : '–';
    $('corrText').textContent = isNum(norm)
      ? '響度校正 ' + signed(norm) + ' dB（原片 ' + (isNum(lufs) ? fmt(lufs) : '?') + ' → 目標 ' + (isNum(target) ? fmt(target) : '?') + ' LUFS）'
      : '';

    renderDevice(res);
    $('baseLine').textContent = res.manual
      ? '目標響度：使用你在「音量測試」自己設定的值'
      : res.baseN >= 3
        ? '你的基準 ' + fmt(res.base) + ' LUFS（依你的使用習慣' + (res.baseFrozen ? '，已定案' : '，持續觀察中') + '）'
        : '暫用預設基準 ' + fmt(res.base) + ' LUFS（正在觀察你的習慣 ' + res.baseN + '/3）';

    // 護欄狀態
    const g = res.guard;
    if (g) {
      const bits = [];
      bits.push(g.enabled ? '護欄開啟中' : '護欄已關閉');
      if (g.enabled && g.cooldownMs > 0) bits.push('冷卻中（剩 ' + Math.ceil(g.cooldownMs / 1000) + ' 秒）');
      if (g.offset) bits.push('已累計下壓 ' + g.offset.toFixed(1) + ' dB');
      $('guardNote').textContent = bits.join('・');
    } else $('guardNote').textContent = '';

    renderLearned(scene, res);
    renderWhy(res, scene);
    renderSuggest(res, target);
  }

  /* ── 為什麼是這個音量？（把目標算式攤開，透明化）── */
  function renderWhy(res, scene) {
    const box = $('whyBox');
    if (!box) return;
    const target = isNum(res.target) ? res.target : null;
    if (target == null) { box.textContent = ''; return; }
    const label = SCENE_LABEL[scene] || scene;
    // 手動模式的 res.base 仍是「習慣基準」（舊欄位語意不變），算式要用 targetBase
    const usedBase = isNum(res.targetBase) ? res.targetBase : (isNum(res.base) ? res.base : 0);
    const parts = [];
    if (res.manual) {
      parts.push('基準 ' + fmt(usedBase) + '（你在音量測試／進階設定手動指定）');
    } else if (res.baseN >= 3) {
      parts.push('基準 ' + fmt(usedBase) + '（你的習慣' + (res.baseFrozen ? '，已定案' : '，觀察中 ' + res.baseN + '/6') + '）');
    } else {
      parts.push('基準 ' + fmt(usedBase) + '（預設值，正在觀察你的習慣 ' + (res.baseN || 0) + '/3）');
    }
    const rel = isNum(res.rel) ? res.rel : 0;
    parts.push('場景修正 ' + signed(rel) + '（' + label + '）');
    const o = res.offsets || {};
    const total = isNum(o.total) ? o.total : 0;
    if (total) {
      const bits = [];
      if (o.g) bits.push('全站 ' + signed(o.g));
      if (o.s) bits.push('場景 ' + signed(o.s));
      if (o.p) bits.push('時段 ' + signed(o.p));
      if (o.h) bits.push('此網站 ' + signed(o.h));
      if (o.hs) bits.push('網站×場景 ' + signed(o.hs));
      parts.push('學習偏移 ' + signed(total) + '（' + bits.join('、') + '）');
    } else {
      parts.push('學習偏移 0');
    }
    const raw = usedBase + rel + total;
    const clamped = raw < -30 - 0.05 || raw > -8 + 0.05;
    box.textContent = '';
    box.append(
      el('div', { class: 'why-eq', text: parts.join(' ＋ ') }),
      el('div', { class: 'why-total',
        text: '＝ ' + fmt(target) + ' LUFS' +
          (clamped ? '（合計 ' + fmt(raw) + '，超出範圍已限制在 −30 ～ −8）' : '') +
          (res.learnOn === false ? '；學習已關閉，偏移固定為 0' : '') })
    );
  }

  /* ── 連續同方向調整 → 建議目標（一鍵套用）── */
  let lastSuggestDb = 0, suggestDoneUntil = 0;
  function renderSuggest(res, target) {
    const box = $('suggest');
    const streak = res?.volStreak || 0, dir = res?.volStreakDir || 0;
    const learnOn = res && res.learnOn === false ? false : settings.learn !== false;
    if (!(streak >= 3) || !dir || res.manual || !learnOn || !isNum(target) || Date.now() < suggestDoneUntil) {
      box.hidden = true; lastSuggestDb = 0; return;
    }
    // 連續 3～5 次 → 建議 ±2 dB；6 次以上 → 最多 ±3 dB；對齊到 0.5 dB
    const step = Math.min(3, Math.max(1, Math.round(streak / 2)));
    const want = Math.round((target + dir * step) * 2) / 2;
    const next = clamp(want, -30, -8);
    const db = Math.round((next - target) * 2) / 2;
    if (Math.abs(db) < 0.5) { box.hidden = true; lastSuggestDb = 0; return; }
    lastSuggestDb = db;
    const C = window.ALCore;
    const dev = C?.deviceOf ? C.deviceOf(settings) : 'default';
    const devLabel = dev !== 'default' ? (C?.DEVICES?.[dev]?.label || '') + '的' : '';
    $('suggestText').textContent = '你連續 ' + streak + ' 次往' + (dir > 0 ? '大聲' : '小聲') +
      '的方向調。要把' + devLabel + '目標從 ' + fmt(target) + ' 改成 ' + fmt(next) + ' LUFS 嗎？';
    box.hidden = false;
  }

  /* ── 沒有 chrome.* 時的預覽模式（僅供用瀏覽器檢視版面）── */
  function renderPreview() {
    const res = {
      scene: 'speech', target: -18, lufs: -22.4, gain: 2.1, norm: 4.4, locked: true, fromMemory: false,
      base: -18, baseN: 2, baseFrozen: false, manual: false, rel: -2,
      offsets: { g: 0.6, s: 1.2, p: 0, h: 0.9, hs: 0.4, total: 3.1 },
      learnN: 7, learnOn: true, calProgress: 1, baseProgress: 0.33,
      volStreak: 3, volStreakDir: 1,
      sceneConfidence: 1.2, sceneSource: 'auto', sceneSignals: ['標題含「教學」', '語音頻段比例高'],
      guard: { enabled: true, cooldownMs: 0, lastAt: null, offset: 0 }
    };
    renderStatus(res);
    model = { n: 7, g: 0.6, s: { speech: 1.2 }, p: { day: 0 }, h: { 'bilibili.com': 0.9 },
              hs: { 'bilibili.com|speech': 0.4 }, base: { 'bilibili.com': { xs: [1, 2], v: -18, frozen: false } },
              vm: { 'bilibili.com/video/BV1x': { c: -22, d: 300 } }, bias: { 'bilibili.com': -0.8 } };
    host = host || 'bilibili.com';
    renderLearned('speech', res);
  }

  /* ── 啟動 ── */
  async function init() {
    if (window.AL.C) {
      [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      let url = null;
      try { url = new URL(tab?.url || ''); } catch {}
      if (!url || !/^https?:$/.test(url.protocol)) {
        $('host').textContent = '';
        setState('', '此頁面不支援', '請在一般網頁（http/https）使用。', 'idle', '不支援');
        $$('.card, details.more, .nudge, .foot, .sponsor').forEach(elx => elx.classList.add('disabled-area'));
        return;
      }
      host = url.hostname;
    } else {
      host = 'bilibili.com';
    }
    $('host').textContent = host;
    $('host').title = host;

    await getSettings();
    model = (await storeGet('model')).model || {};
    renderControls();
    renderLearned();

    $('enable').addEventListener('change', async e => {
      await saveSettings(s => {
        const set = new Set(s.disabledHosts);
        if (e.target.checked) set.delete(host); else set.add(host);
        s.disabledHosts = [...set];
      });
      renderControls(); poll();
    });

    $$('.seg button').forEach(b => b.addEventListener('click', async () => {
      await saveSettings(s => {
        if (b.dataset.scene === 'auto') delete s.siteScene[host]; else s.siteScene[host] = b.dataset.scene;
      });
      renderControls();
      setTimeout(poll, 300);
    }));

    $$('#devSeg button').forEach(b => b.addEventListener('click', async () => {
      // 再點一次目前亮著的裝置 → 回到「未指定（共用）」
      const cur = window.ALCore?.deviceOf ? window.ALCore.deviceOf(settings) : 'default';
      const next = cur === b.dataset.dev ? 'default' : b.dataset.dev;
      await saveSettings(s => { s.device = { ...(s.device || {}), cur: next, at: Date.now() }; });
      renderDevice();
      setTimeout(poll, 300);
    }));

    $('reset').addEventListener('click', async () => {
      if (!resetArmed) {                       // 兩段式確認，避免誤按
        resetArmed = true;
        $('reset').textContent = '再按一次確認';
        setTimeout(() => { resetArmed = false; $('reset').textContent = '重設'; }, 3000);
        return;
      }
      const m = (await storeGet('model')).model || {};
      // 共用資料與每個裝置各自的資料都清掉這個網站
      const clear = x => {
        delete x.h?.[host]; delete x.base?.[host]; delete x.bias?.[host];
        for (const k of Object.keys(x.hs || {})) if (k.startsWith(host + '|')) delete x.hs[k];
        for (const k of Object.keys(x.vm || {})) if (k.startsWith(host)) delete x.vm[k];
      };
      clear(m);
      for (const d of Object.values(m.dev || {})) if (d && typeof d === 'object') clear(d);
      await storeSet({ model: m });
      model = m;
      resetArmed = false;
      $('reset').textContent = '重設';
      renderLearned();
      poll();
    });

    $('guard').addEventListener('change', async e => {
      await saveSettings(s => { s.guard = e.target.checked; });
      renderControls();
    });

    const nudge = db => async () => {
      if (!window.AL.C) return;
      try { await chrome.tabs.sendMessage(tab.id, { type: 'nudge', db }); } catch {}
      await poll();   // poll → renderStatus 已用新的 status 重畫學習偏移；不要再呼叫無參數的 renderLearned()（會拿舊 model 蓋掉）
    };
    $('up').addEventListener('click', nudge(2));
    $('down').addEventListener('click', nudge(-2));

    $('suggestApply').addEventListener('click', async () => {
      if (!window.AL.C || !lastSuggestDb) return;
      const db = lastSuggestDb;
      try { await chrome.tabs.sendMessage(tab.id, { type: 'nudge', db }); } catch {}
      suggestDoneUntil = Date.now() + 30000;    // 剛套用完先不再跳建議
      $('suggest').hidden = true;
      await poll();
    });

    $('whyToggle').addEventListener('click', () => {
      const box = $('whyBox');
      box.hidden = !box.hidden;
      $('whyToggle').setAttribute('aria-expanded', String(!box.hidden));
      $('whyToggle').textContent = box.hidden ? '為什麼是這個音量？' : '收起說明';
    });

    $('fixAutoBtn').addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'openSetup', step: 'autoplay' }); window.close();
    });
    $('calib').addEventListener('click', () => {
      if (!window.AL.C) return;
      chrome.tabs.create({ url: chrome.runtime.getURL('calibrate.html') }); window.close();
    });
    $('guide').addEventListener('click', () => {
      if (!window.AL.C) return;
      chrome.runtime.sendMessage({ type: 'openSetup' }); window.close();
    });
    $('opts').addEventListener('click', () => {
      if (!window.AL.C) return;
      chrome.runtime.openOptionsPage();
    });

    $('updateOpen').addEventListener('click', () => openTab($('updateOpen').dataset.url || RELEASE_PAGE));
    $('updateLater').addEventListener('click', async () => {
      const { update: u = {} } = await storeGet('update');
      if (!u.latest) return;
      await storeSet({ update: { ...u, skipped: u.latest } });
      $('updateCard').hidden = true;
    });
    $('sponsorEcpay').addEventListener('click', () => openTab('https://p.ecpay.com.tw/E0E3A'));
    $('sponsorPaypal').addEventListener('click', () => openTab('https://www.paypal.com/ncp/payment/GJS4D5VTSVWG4'));

    poll();
    setInterval(poll, 600);
    refreshUpdate();
  }

  init();
})();
