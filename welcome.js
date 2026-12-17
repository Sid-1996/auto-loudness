/* Auto Loudness — 設定引導頁
   五個步驟以時間軸呈現，並顯示「現在走到第幾步、還差什麼」。 */
(function () {
  'use strict';
  const { $, storeGet, storeSet, setPill, setBar } = window.AL;

  const STEP_NAMES = { autoplay: '讓它自動開始', pin: '釘選到工具列', target: '做一次音量測試' };
  const OPTIONAL_NAMES = { inc: '無痕模式也要用', advanced: '接 LLM 讓場景更準' };

  function pill(id, tone, text) { setPill($(id), tone, text); }

  /* ── 步驟狀態與總進度 ── */
  async function refresh() {
    const { setup = {} } = await storeGet('setup');
    const { settings = {} } = await storeGet('settings');
    const dev = settings.device?.cur;
    const tg = (dev && dev !== 'default' && settings.device?.targets?.[dev]) || settings.target;
    // 目前的輸出裝置先看它自己的目標，沒設過就沿用共用目標（與 core.js 的 targetForDevice 同義）

    /* ① 自動啟動 */
    let sAutoplay = 'todo';
    if (setup.autoplay === true) { pill('st-autoplay', 'ok', '✓ 已開啟，完全自動'); sAutoplay = 'done'; }
    else if (setup.dismissed) { pill('st-autoplay', 'idle', '已略過（每個新分頁點一下）'); sAutoplay = 'skipped'; }
    else if (setup.autoplay === false) { pill('st-autoplay', 'warn', '尚未開啟'); sAutoplay = 'todo'; }
    else { pill('st-autoplay', 'idle', '尚未檢測'); sAutoplay = 'todo'; }

    /* ③ 舒適音量 */
    let sTarget = 'todo';
    if (tg?.mode === 'manual') { pill('st-target', 'ok', '✓ 已設定 ' + tg.base.toFixed(1) + ' LUFS'); sTarget = 'done'; }
    else { pill('st-target', 'idle', '自動（依習慣推算）'); sTarget = 'todo'; }

    /* ② 釘選 */
    let sPin = 'todo';
    try {
      const u = await chrome.action.getUserSettings();
      sPin = u.isOnToolbar ? 'done' : 'todo';
      pill('st-pin', u.isOnToolbar ? 'ok' : 'warn', u.isOnToolbar ? '✓ 已釘選' : '尚未釘選');
    } catch { pill('st-pin', 'idle', '請自行確認'); }

    /* ④ 無痕 */
    let sInc = 'todo';
    try {
      const inc = await chrome.extension.isAllowedIncognitoAccess();
      sInc = inc ? 'done' : 'todo';
      pill('st-inc', inc ? 'ok' : 'idle', inc ? '✓ 已允許' : '未允許（選填）');
    } catch { pill('st-inc', 'idle', '—'); }

    applySteps({ autoplay: sAutoplay, pin: sPin, target: sTarget, inc: sInc });
  }

  function applySteps(st) {
    const map = { 'step-autoplay': st.autoplay, 'step-pin': st.pin, 'step-target': st.target, 'step-incognito': st.inc };
    // 第一個還沒完成的必要步驟＝現在的位置
    const required = ['autoplay', 'pin', 'target'];
    let currentAssigned = false;
    for (const k of required) {
      const id = 'step-' + k;
      const state = st[k] === 'done' ? 'done' : (st[k] === 'skipped' ? 'skipped' : (currentAssigned ? 'todo' : 'current'));
      if (state === 'current') currentAssigned = true;
      const node = $(id);
      if (node) node.dataset.state = state;
    }
    for (const [id, s] of Object.entries(map)) {
      const node = $(id);
      if (!node) continue;
      if (node.dataset.state !== 'current' && node.dataset.state !== 'done') {
        node.dataset.state = s === 'done' ? 'done' : (s === 'skipped' ? 'skipped' : node.dataset.state || 'todo');
      }
    }
    // 選填步驟
    const inc = $('step-incognito');
    if (inc) inc.dataset.state = st.inc === 'done' ? 'done' : 'todo';
    const adv = $('step-advanced');
    if (adv) adv.dataset.state = 'todo';

    // 進度條：只算三個必要步驟（略過也算處理過）
    const done = required.filter(k => st[k] === 'done' || st[k] === 'skipped').length;
    setBar($('progBar'), done, required.length, done === required.length ? 'ok' : '');
    $('progCount').textContent = done + '/' + required.length;

    const remain = required.filter(k => !(st[k] === 'done' || st[k] === 'skipped'));
    const next = $('progNext');
    if (!remain.length) next.innerHTML = '<b>三個必要步驟都完成了 🎉</b>　現在直接去看影片就好。';
    else {
      const first = remain[0];
      next.innerHTML = '現在在<b>第 ' + (required.indexOf(first) + 1) + ' 步：' + STEP_NAMES[first] + '</b>。' +
        '還差：' + remain.map(k => STEP_NAMES[k]).join('、') + '。';
    }

    // 每張卡片的「還差什麼」
    const todo = (id, text) => { const n = $(id); if (n) n.textContent = text; };
    todo('todo-autoplay', st.autoplay === 'done' ? '已完成：之後開影片不用點任何東西。'
      : st.autoplay === 'skipped' ? '已略過：每個新分頁點一下頁面就會開始。'
      : '還差：選一個做法，然後按「立即檢測」確認。');
    todo('todo-pin', st.pin === 'done' ? '已完成：隨時可以看狀態、回報太大聲／太小聲。' : '還差：到工具列把 Auto Loudness 釘選起來。');
    todo('todo-target', st.target === 'done' ? '已完成：所有影片都會調成這個響度。' : '還差：做一次音量測試，存下你舒服的數值。');
    todo('todo-inc', st.inc === 'done' ? '已完成：無痕視窗也會自動調整。' : '選填：用無痕視窗看影片才需要。');
  }

  /* ── ① 自動啟動 ── */
  const ARG = '--autoplay-policy=no-user-gesture-required';
  $('copy-arg').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(ARG);
      $('msg-autoplay').textContent = '已複製參數，貼到 Chrome 捷徑「目標」欄位最後面（前面留一個空格）。';
    } catch { $('msg-autoplay').textContent = '請手動輸入：' + ARG; }
  });

  // 只做一件事：在 Chrome 的捷徑（工作列、開始功能表、桌面）的啟動參數後面加上 ARG
  const SCRIPT = [
    '@echo off',
    'echo Auto Loudness: adding the autoplay argument to Chrome shortcuts...',
    `powershell -NoProfile -ExecutionPolicy Bypass -Command "$arg='${ARG}'; $sh=New-Object -ComObject WScript.Shell; ` +
    `$dirs=@($env:APPDATA+'\\Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar',$env:APPDATA+'\\Microsoft\\Windows\\Start Menu\\Programs',` +
    `$env:ProgramData+'\\Microsoft\\Windows\\Start Menu\\Programs',[Environment]::GetFolderPath('Desktop'),[Environment]::GetFolderPath('CommonDesktopDirectory')); ` +
    `$n=0; foreach($d in $dirs){ Get-ChildItem $d -Filter *.lnk -Recurse -ErrorAction SilentlyContinue | ForEach-Object { try { ` +
    `$l=$sh.CreateShortcut($_.FullName); if($l.TargetPath -match 'chrome\\.exe$' -and $l.Arguments -notmatch 'autoplay-policy'){ ` +
    `$l.Arguments=($l.Arguments+' '+$arg).Trim(); $l.Save(); $n++; Write-Host ('OK   '+$_.FullName) } } ` +
    `catch { Write-Host ('SKIP (no permission) '+$_.FullName) } } }; Write-Host ('Done. Shortcuts changed: '+$n)"`,
    'echo.',
    'echo Now close Chrome completely (also from the system tray) and reopen it from a shortcut.',
    'pause'
  ].join('\r\n');

  $('dl-script').addEventListener('click', () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([SCRIPT], { type: 'application/octet-stream' }));
    a.download = 'auto-loudness-setup.bat';
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    $('msg-autoplay').textContent = '已下載 auto-loudness-setup.bat。請開啟它；Chrome 若提示檔案可能有風險，選「保留」。';
  });

  $('check').addEventListener('click', async () => {
    const b = $('check');
    b.disabled = true;
    $('msg-autoplay').textContent = '檢測中…（會短暫開一個背景分頁）';
    let r = null;
    try { r = await chrome.runtime.sendMessage({ type: 'checkAutoplay' }); } catch {}
    b.disabled = false;
    $('msg-autoplay').textContent =
      r === true ? '✓ 檢測成功：已可全自動！之後直接看影片就好。' :
      r === false ? '還沒生效：請確認已「完全關閉 Chrome」，並用加了參數的捷徑重新開啟。' :
      '沒有收到結果（可能無法連線 example.com）。打開任一網頁後再試一次。';
    refresh();
  });

  $('skip').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'dismissSetup' });
    $('msg-autoplay').textContent = '好的，不再提醒。想改變主意隨時可以回到這頁。';
    refresh();
  });

  /* ── ④⑤ ── */
  $('go-ext').addEventListener('click', () => {
    chrome.tabs.create({ url: 'chrome://extensions/?id=' + chrome.runtime.id }).catch(() => {});
  });
  $('go-opts').addEventListener('click', () => chrome.runtime.openOptionsPage());

  /* ── ③ 舒適音量 ── */
  $('go-calib').addEventListener('click', () => chrome.tabs.create({ url: chrome.runtime.getURL('calibrate.html') }));

  async function loadPrefs() {
    const { model: m = {} } = await storeGet('model');
    $('night').checked = (m.seedN || 0) <= -2;
  }
  async function savePrefs() {
    const newN = $('night').checked ? -3 : 0;
    const { model: m = {} } = await storeGet('model');
    const clamp = x => Math.min(10, Math.max(-10, x));
    (m.p ||= {}).night = clamp((m.p.night || 0) + newN - (m.seedN || 0));
    m.seedN = newN;
    await storeSet({ model: m });
    $('saved').textContent = '✓ 已儲存';
    setTimeout(() => { $('saved').textContent = ''; }, 1800);
  }
  $('night').addEventListener('change', savePrefs);

  /* ── 即時更新狀態 ── */
  if (window.AL.C) {
    chrome.storage.onChanged.addListener((ch, area) => { if (area === 'local' && ch.setup) refresh(); });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
    setInterval(refresh, 2000);
  }

  loadPrefs();
  if (!window.AL.C) {
    // 沒有 chrome.* 時的預覽狀態（只用瀏覽器看版面時）
    applySteps({ autoplay: 'done', pin: 'done', target: 'todo', inc: 'todo' });
    pill('st-autoplay', 'ok', '✓ 已開啟，完全自動');
    pill('st-pin', 'ok', '✓ 已釘選');
    pill('st-target', 'idle', '自動（依習慣推算）');
    pill('st-inc', 'idle', '未允許（選填）');
  } else {
    refresh();
  }
  if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView({ block: 'center' });
})();
