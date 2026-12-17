/* Auto Loudness — 進階設定
   五個主題分區：① 網站停用 ② 場景固定 ③ 目標響度 ④ LLM ⑤ 學習資料檢視。
   儲存時「合併」到既有 settings，不會把其他欄位洗掉。 */
(function () {
  'use strict';
  const { $, $$, el, storeGet, storeSet, fmt, signed } = window.AL;

  const SCENES = { speech: '人聲／教學', music: '音樂', action: '遊戲／動作', short: '短影音' };
  const RELEASE_PAGE = 'https://github.com/Sid-1996/auto-loudness/releases';
  const DEF = {
    disabledHosts: [],
    siteScene: {},
    guard: true,
    learn: true,
    updateCheck: true,
    llm: { enabled: false, provider: 'ollama', endpoint: 'http://localhost:11434', model: 'qwen2.5:1.5b', apiKey: '' }
  };
  let settings = null, model = null, devChoice = 'default';

  /* ── 輸出裝置（耳機／喇叭） ── */
  function renderDevice() {
    const C = window.ALCore, d = C?.DEVICES?.[devChoice];
    $$('#devSeg button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.dev === devChoice)));
    $('devNote').textContent = devChoice === 'default'
      ? '目前：未指定（所有裝置共用同一份目標與學習）。'
      : '目前：' + (d?.label || devChoice) + '（' + (d?.note || '') + '）。它的目標響度與學習資料和別的裝置分開；第一次切過去時會從共用資料開始。';
  }

  /* ── 讀取 ── */
  async function load() {
    const s = await storeGet(['settings', 'model']);
    const raw = s.settings || {};
    settings = { ...DEF, ...raw, llm: { ...DEF.llm, ...(raw.llm || {}) } };
    settings.siteScene ||= {};
    settings.disabledHosts ||= [];
    model = s.model || {};

    $('hosts').value = settings.disabledHosts.join('\n');
    $('siteScene').value = Object.entries(settings.siteScene).map(([h, s]) => h + ' = ' + s).join('\n');
    $('llmOn').checked = settings.llm.enabled;
    $('provider').value = settings.llm.provider;
    $('endpoint').value = settings.llm.endpoint;
    $('model').value = settings.llm.model;
    $('apiKey').value = settings.llm.apiKey;
    $('updateOn').checked = settings.updateCheck !== false;

    const t = settings.target || {};
    const manual = t.mode === 'manual';
    $('mode-auto').checked = !manual;
    $('mode-manual').checked = manual;
    $('base').value = Number.isFinite(t.base) ? t.base : -20;
    $('relMusic').value = Number.isFinite(t.rel?.music) ? t.rel.music : 1;
    $('relAction').value = Number.isFinite(t.rel?.action) ? t.rel.action : -2;
    syncTargetMode();

    devChoice = window.ALCore?.deviceOf ? window.ALCore.deviceOf(settings) : 'default';
    $('devPrompt').checked = settings.device?.prompt !== false;
    renderDevice();

    renderCounts();
    renderLearn();
    renderUpdate((await storeGet('update')).update || {});
  }

  /* ── 版本與更新（只提醒，不下載） ── */
  function currentVersion() {
    return window.AL.C ? chrome.runtime.getManifest().version : '';
  }

  function renderUpdate(u = {}) {
    const cur = currentVersion();
    $('verNow').textContent = cur ? '目前版本：v' + cur : '目前版本：–';
    const at = u.checkedAt ? new Date(u.checkedAt).toLocaleString() : '';
    if (u.latest) {
      const latest = String(u.latest).replace(/^v/i, '');
      const isNew = !!cur && window.ALCore?.isNewerVersion?.(u.latest, cur);
      $('verLatest').textContent = '最新 Release：v' + latest + (isNew ? '（有新版本）' : '（已是最新）') +
        (at ? '　上次檢查：' + at : '');
    } else {
      $('verLatest').textContent = at ? '尚未取得 Release 資訊（上次檢查：' + at + '）' : '尚未檢查過 Release。';
    }
    $('updateMsg').textContent = u.error ? '上次檢查失敗：' + u.error + '（不影響其他功能）' : '';
  }

  function syncTargetMode() {
    const manual = $('mode-manual').checked;
    $('manualBox').style.opacity = manual ? '1' : '.45';
    $('manualBox').style.pointerEvents = manual ? 'auto' : 'none';
    $('targetNote').textContent = manual
      ? '目前：手動指定。目標響度 = 基準 + 場景相對值 + 學到的偏移。'
      : '目前：自動。會用你這個網站的習慣基準推算目標響度。';
  }

  function renderCounts() {
    const n = settings.disabledHosts.length;
    $('hosts-hint').textContent = n ? n + ' 個網站被停用：' + settings.disabledHosts.join('、') : '目前沒有停用任何網站。';
    const keys = Object.keys(settings.siteScene);
    $('sceneCount').textContent = keys.length;
    $('sceneList').textContent = keys.length
      ? keys.map(h => h + ' → ' + (SCENES[settings.siteScene[h]] || settings.siteScene[h])).join('　・　')
      : '';
  }

  /* ── 學習資料檢視 ── */
  function row(name, content, value) {
    return el('tr', {},
      el('td', { text: name }),
      el('td', { text: content }),
      el('td', { class: 'num', text: value }));
  }
  function renderLearn() {
    const C = window.ALCore;
    const dev = C?.deviceOf ? C.deviceOf(settings) : 'default';
    const m = C?.modelForDevice ? C.modelForDevice(model, dev) : (model || {});
    const body = $('learnBody');
    body.textContent = '';
    const total = (m.g || 0);
    const sceneCount = Object.keys(m.s || {}).length;
    const hostCount = Object.keys(m.h || {}).length;
    const vmCount = Object.keys(m.vm || {}).length;
    const baseHosts = Object.keys(m.base || {});

    body.append(row('調整次數', '你一共調整過幾次（學到的資料就是從這裡來的）', (m.n || 0) + ' 次'));
    body.append(row('全站偏移', '所有網站共用的整體偏好', signed(m.g || 0) + ' dB'));
    body.append(row('場景偏移', '人聲／音樂／遊戲等各場景分別學到的修正（' + sceneCount + ' 種）',
      sceneCount ? Object.entries(m.s).map(([k, v]) => k + ' ' + signed(v)).join('　') : '—'));
    body.append(row('時段偏好', '白天／深夜的不同感覺',
      Object.keys(m.p || {}).length ? Object.entries(m.p).map(([k, v]) => k + ' ' + signed(v)).join('　') : '—'));
    body.append(row('網站偏移', '每個網站各自學到的修正（' + hostCount + ' 個網站）',
      hostCount ? Object.entries(m.h).map(([k, v]) => k + ' ' + signed(v)).join('　') : '—'));
    body.append(row('網站×場景', '同一個網站、不同影片類型的修正',
      Object.keys(m.hs || {}).length ? Object.keys(m.hs).length + ' 組' : '—'));
    body.append(row('習慣基準', '每個網站的「你平常喜歡多大聲」（' + baseHosts.length + ' 個網站）',
      baseHosts.length ? baseHosts.map(h => {
        const b = m.base[h] || {};
        return h + ' ' + fmt(b.v, 1) + ' LUFS（看過 ' + (b.xs?.length || 0) + ' 支' + (b.frozen ? '・已定案' : '') + '）';
      }).join('　') : '—'));
    body.append(row('片頭偏移', '每支影片開頭的響度偏差（下次校準會先修正）',
      Object.keys(m.bias || {}).length ? Object.entries(m.bias).map(([k, v]) => k + ' ' + signed(v)).join('　') : '—'));
    body.append(row('影片記憶', '記得幾支影片的響度，重看時直接套用', vmCount + ' 支'));
    const devs = (model || {}).dev || {};
    body.append(row('輸出裝置設定檔', '上表是目前裝置的資料；耳機／喇叭各自有獨立的偏移與習慣基準',
      Object.keys(devs).length ? Object.entries(devs).map(([k, d]) =>
        (C?.DEVICES?.[k]?.label || k) + '：學 ' + (d?.n || 0) + ' 次・全站偏移 ' + signed(d?.g || 0) + ' dB').join('　') : '—'));
    body.append(row('資料版本', '量測方式版本（升級時會自動清掉不相容的部分）', 'v' + (m.v ?? '—')));

    $('learnSummary').textContent =
      '目前一共學到 ' + (m.n || 0) + ' 次調整；全站整體偏移 ' + signed(total) + ' dB，' +
      '涵蓋 ' + hostCount + ' 個網站、' + sceneCount + ' 種場景、' + vmCount + ' 支影片記憶。';
    $('modelJson').textContent = JSON.stringify(model, null, 2);
  }

  /* ── 事件 ── */
  $('provider').addEventListener('change', () => {
    const openai = $('provider').value === 'openai';
    if (!settings.llm.endpoint || settings.llm.endpoint === 'http://localhost:11434' || settings.llm.endpoint === 'https://api.openai.com/v1') {
      $('endpoint').value = openai ? 'https://api.openai.com/v1' : 'http://localhost:11434';
      $('model').value = openai ? 'gpt-4o-mini' : 'qwen2.5:1.5b';
    }
  });
  $$('input[name=targetMode]').forEach(r => r.addEventListener('change', syncTargetMode));
  $$('#devSeg button').forEach(b => b.addEventListener('click', () => { devChoice = b.dataset.dev || 'default'; renderDevice(); }));

  $('checkUpdate').addEventListener('click', async () => {
    const b = $('checkUpdate');
    b.disabled = true;
    $('updateMsg').textContent = '檢查中…';
    let r = null;
    try { r = await chrome.runtime.sendMessage({ type: 'checkUpdate', force: true }); } catch {}
    b.disabled = false;
    if (!r) { $('updateMsg').textContent = '沒有收到結果，請稍後再試。'; return; }
    renderUpdate(r);
    if (!r.error) $('updateMsg').textContent = r.latest ? '✓ 檢查完成。' : '✓ 檢查完成，但沒有版本資訊。';
  });

  $('openRelease').addEventListener('click', async () => {
    const u = (await storeGet('update')).update || {};
    chrome.tabs.create({ url: u.url || RELEASE_PAGE });
  });

  $('save').addEventListener('click', async () => {
    // 存檔前先讀「最新」的 settings（可能剛好在別的頁面改過，例如音量測試頁存了目標響度）
    const cur = (await storeGet('settings')).settings || {};
    const hosts = $('hosts').value.split('\n').map(x => x.trim().toLowerCase()).filter(Boolean);
    const siteScene = {};
    for (const line of $('siteScene').value.split('\n')) {
      const m = line.match(/^\s*([^=\s]+)\s*=\s*([a-z]+)\s*$/i);
      if (m && SCENES[m[2]]) siteScene[m[1].trim().toLowerCase()] = m[2];
    }
    const manual = $('mode-manual').checked;
    const prevTarget = cur.target || {};
    const target = manual
      ? { mode: 'manual', base: Number($('base').value), rel: { music: Number($('relMusic').value), action: Number($('relAction').value) }, at: Date.now() }
      : { ...prevTarget, mode: 'auto' };

    // 輸出裝置：只有真的換了才更新 at（彈窗用它判斷「裝置變動後是否已確認過」）
    const prevDev = window.ALCore?.deviceOf ? window.ALCore.deviceOf(cur) : 'default';
    const device = { ...(cur.device || {}), cur: devChoice, prompt: $('devPrompt').checked };
    if (devChoice !== prevDev) device.at = Date.now();

    // 只覆寫這個頁面負責的欄位；其餘欄位（target 以外的 guard / learn / 任何自訂欄位…）原封不動保留
    const next = { ...cur, disabledHosts: hosts, siteScene, target, device, updateCheck: $('updateOn').checked };
    next.llm = { ...(cur.llm || {}), enabled: $('llmOn').checked, provider: $('provider').value,
                 endpoint: $('endpoint').value.trim(), model: $('model').value.trim(), apiKey: $('apiKey').value };
    await storeSet({ settings: next });
    settings = { ...settings, ...next };
    renderCounts();
    $('msg').textContent = '✓ 已儲存（已開啟的分頁請重新整理）';
    setTimeout(() => { $('msg').textContent = ''; }, 3000);
  });

  $('reset').addEventListener('click', async () => {
    const m = (await storeGet('model')).model || {};
    m.g = 0; m.s = {}; m.p = {}; m.h = {}; m.hs = {}; m.base = {}; m.bias = {}; m.vm = {}; m.n = 0; delete m.dev;
    await storeSet({ model: m });
    model = m;
    renderLearn();
    $('msg').textContent = '已清除所有學習到的偏好。';
  });

  load();
})();
