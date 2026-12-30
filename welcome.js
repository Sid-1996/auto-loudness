/* Auto Loudness — 設定引導頁
   五個步驟以時間軸呈現，並顯示「現在走到第幾步、還差什麼」。 */
(function () {
  'use strict';
  const { $, storeGet, storeSet, setPill, setBar } = window.AL;

  const STEP_NAMES = { pin: '釘選到工具列', target: '做一次音量測試' };
  const STEP_NUMBERS = { pin: 2, target: 3 };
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
    let sAutoplay = 'skipped';
    if (setup.autoplay === true) { pill('st-autoplay', 'ok', '✓ 全自動已開啟'); sAutoplay = 'done'; }
    else if (setup.dismissed) pill('st-autoplay', 'idle', '已略過（受阻時點頁面）');
    else if (setup.autoplay === false) pill('st-autoplay', 'idle', '選用：目前需要頁面互動');
    else pill('st-autoplay', 'idle', '選用：受阻時點頁面即可');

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
    const required = ['pin', 'target'];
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

    // 進度條只追蹤釘選與目標；全自動啟動是選用設定。
    const done = required.filter(k => st[k] === 'done' || st[k] === 'skipped').length;
    setBar($('progBar'), done, required.length, done === required.length ? 'ok' : '');
    $('progCount').textContent = done + '/' + required.length;

    const remain = required.filter(k => !(st[k] === 'done' || st[k] === 'skipped'));
    const next = $('progNext');
    if (!remain.length) next.innerHTML = '<b>兩個必要步驟都完成了 🎉</b>　現在直接去看影片就好。';
    else {
      const first = remain[0];
      next.innerHTML = '現在在<b>第 ' + STEP_NUMBERS[first] + ' 步：' + STEP_NAMES[first] + '</b>。' +
        '還差：' + remain.map(k => STEP_NAMES[k]).join('、') + '。';
    }

    // 每張卡片的「還差什麼」
    const todo = (id, text) => { const n = $(id); if (n) n.textContent = text; };
    todo('todo-autoplay', st.autoplay === 'done' ? '已完成：影片開啟後會自動開始處理。'
      : '選用：如果 Chrome 擋住音訊，在影片頁點一下即可開始；也可設定全自動模式。');
    todo('todo-pin', st.pin === 'done' ? '已完成：隨時可以看狀態、回報太大聲／太小聲。' : '還差：到工具列把 Auto Loudness 釘選起來。');
    todo('todo-target', st.target === 'done' ? '已完成：所有影片都會調成這個響度。' : '還差：做一次音量測試，存下你舒服的數值。');
    todo('todo-inc', st.inc === 'done' ? '已完成：無痕視窗也會自動調整。' : '選填：用無痕視窗看影片才需要。');
  }

  /* ── ① 自動啟動 ── */
  const ARG = '--autoplay-policy=no-user-gesture-required';
  $('copy-arg').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(ARG);
      $('msg-autoplay').textContent = '已複製參數。可貼到你要使用的 Chrome 捷徑「目標」欄位最後面（前面留一個空格）。';
    } catch { $('msg-autoplay').textContent = '請手動輸入：' + ARG; }
  });

  // 建立專用桌面捷徑，保留找到的 Chrome 捷徑參數；不修改任何既有捷徑。
  const SCRIPT = [
    '@echo off',
    'echo Creating a dedicated Chrome shortcut for Auto Loudness...',
    `powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; $arg='${ARG}'; try { ` +
    `$sh=New-Object -ComObject WScript.Shell; $desktop=[Environment]::GetFolderPath('Desktop'); $source=$null; ` +
    `$dirs=@($desktop,($env:APPDATA+'\\Microsoft\\Windows\\Start Menu\\Programs'),` +
    `($env:APPDATA+'\\Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar'),` +
    `($env:ProgramData+'\\Microsoft\\Windows\\Start Menu\\Programs')); ` +
    `foreach($d in $dirs){ if(Test-Path $d){ foreach($f in (Get-ChildItem -LiteralPath $d -Filter '*.lnk' -Recurse -File -ErrorAction SilentlyContinue)){ ` +
    `try { $candidate=$sh.CreateShortcut($f.FullName); if($candidate.TargetPath -match '(?i)\\\\chrome\\.exe$'){ $source=$candidate; break } } catch {} } }; if($source){ break } }; ` +
    `$target=$null; $shortcutArgs=''; $working=''; $icon=''; if($source){ $target=$source.TargetPath; $shortcutArgs=$source.Arguments; $working=$source.WorkingDirectory; $icon=$source.IconLocation }; ` +
    `if(-not $target){ $paths=@(($env:LOCALAPPDATA+'\\Google\\Chrome\\Application\\chrome.exe'),` +
    `($env:ProgramFiles+'\\Google\\Chrome\\Application\\chrome.exe'),` +
    `([Environment]::GetFolderPath('ProgramFilesX86')+'\\Google\\Chrome\\Application\\chrome.exe')); ` +
    `$target=$paths | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1; ` +
    `if(-not $target){ $cmd=Get-Command chrome.exe -ErrorAction SilentlyContinue; if($cmd){ $target=$cmd.Source } } }; ` +
    `if(-not $target){ throw 'Could not find Google Chrome. Install Chrome, then run this script again.' }; ` +
    `if($shortcutArgs -notmatch '(?:^|\\s)--autoplay-policy(?:=|\\s)'){ $shortcutArgs=($shortcutArgs+' '+$arg).Trim() }; ` +
    `if(-not $working){ $working=Split-Path -Parent $target }; $out=$sh.CreateShortcut((Join-Path $desktop 'Chrome - Auto Loudness.lnk')); ` +
    `$out.TargetPath=$target; $out.Arguments=$shortcutArgs; $out.WorkingDirectory=$working; if($icon){ $out.IconLocation=$icon } else { $out.IconLocation=$target+',0' }; ` +
    `$out.Save(); Write-Host 'Created: Chrome - Auto Loudness.lnk on the Desktop.'; Write-Host 'Close Chrome completely, then reopen it using this shortcut.' ` +
    `} catch { Write-Host $_.Exception.Message; exit 1 }"`,
    'echo.',
    'if errorlevel 1 echo Shortcut creation failed. Check that Chrome is installed and the Desktop is writable.',
    'pause'
  ].join('\r\n');

  $('dl-script').addEventListener('click', () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([SCRIPT], { type: 'application/octet-stream' }));
    a.download = 'auto-loudness-setup.bat';
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    $('msg-autoplay').textContent = '已下載腳本。請開啟 auto-loudness-setup.bat 建立桌面專用捷徑；Chrome 若提示檔案可能有風險，選「保留」。';
  });

  $('check').addEventListener('click', async () => {
    const b = $('check');
    b.disabled = true;
    $('msg-autoplay').textContent = '檢測中…（會短暫開一個背景分頁）';
    let r = null;
    try { r = await chrome.runtime.sendMessage({ type: 'checkAutoplay' }); } catch {}
    b.disabled = false;
    $('msg-autoplay').textContent =
      r === true ? '✓ 全自動模式已生效。' :
      r === false ? '還沒生效：請確認已完全關閉 Chrome，並用桌面的「Chrome - Auto Loudness」捷徑重新開啟。' :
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
