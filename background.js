// 選用：把「站點 / 標題 / 頻道」送給 LLM 做場景判斷（只送這三個欄位，不送音訊）
// 判定規則（文字／網域／路徑）與內容腳本共用 core.js；沒有 LLM 時也能用同一套規則運作
const SCENES = ['speech', 'music', 'action', 'short'];
try { importScripts('core.js'); } catch {}          // 與內容腳本共用同一份純邏輯
const Core = globalThis.ALCore || null;

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'classify') {
    classify(msg.meta).then(sendResponse).catch(() => sendResponse(null));
    return true; // 非同步回應
  }
});

// 沒有 LLM（或 LLM 失敗）時的備援：用同一套多訊號規則判斷，不會因為沒開 LLM 就沒場景
function heuristic(meta) {
  if (!Core) return null;
  try {
    const { scores } = Core.sceneScores({ meta: { host: meta?.host || '', path: meta?.path || '', title: meta?.title || '', channel: meta?.channel || '' } });
    return Core.argmax(scores);
  } catch { return null; }
}

async function classify(meta) {
  const { settings } = await chrome.storage.local.get('settings');
  const llm = settings?.llm;
  if (!llm?.enabled) return heuristic(meta);   // 沒開 LLM → 用同一套規則判斷

  const key = `${llm.model || 'default'}|${meta.host}|${meta.title}|${meta.channel}`.slice(0, 300);
  const { llmCache = {} } = await chrome.storage.local.get('llmCache');
  if (llmCache[key]) return llmCache[key];

  const prompt =
    'Classify the audio content of this web video into exactly one label:\n' +
    '- speech: talk, podcast, tutorial, news, interview\n' +
    '- music: songs, MV, playlists, background music\n' +
    '- action: gameplay, game streams, movies/trailers with loud effects\n' +
    '- short: short-form clips\n' +
    'Reply with JSON only: {"scene":"<label>"}\n' +
    `Host: ${meta.host}\nTitle: ${meta.title}\nChannel: ${meta.channel}`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  let text = '';
  try {
    if (llm.provider === 'openai') {
      const base = (llm.endpoint || 'https://api.openai.com/v1').replace(/\/$/, '');
      const r = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${llm.apiKey || ''}` },
        body: JSON.stringify({
          model: llm.model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [{ role: 'user', content: prompt }]
        })
      });
      text = (await r.json()).choices?.[0]?.message?.content || '';
    } else {
      // Ollama（需設定環境變數 OLLAMA_ORIGINS=chrome-extension://*）
      const base = (llm.endpoint || 'http://localhost:11434').replace(/\/$/, '');
      const r = await fetch(`${base}/api/generate`, {
        method: 'POST',
        signal: ctrl.signal,
        body: JSON.stringify({ model: llm.model, prompt, stream: false, format: 'json', options: { temperature: 0 } })
      });
      text = (await r.json()).response || '';
    }
  } finally {
    clearTimeout(timer);
  }

  let scene = null;
  try { scene = JSON.parse(text).scene; } catch {}
  if (!SCENES.includes(scene)) return null;

  llmCache[key] = scene;
  const keys = Object.keys(llmCache);
  while (keys.length > 300) delete llmCache[keys.shift()]; // 簡單 FIFO，避免無限成長
  await chrome.storage.local.set({ llmCache });
  return scene;
}


/* ───────────── 版本更新通知（只提醒，不自動更新／下載） ───────────── */
// 本擴充沒有 update_url，Chrome 不會自動更新；這裡只向 GitHub Releases 查詢最新版本，
// 有新版本時在工具列徽章與彈窗提示。下載與重新載入由使用者自己處理。
const RELEASE_REPO = 'Sid-1996/auto-loudness';
const RELEASE_API = `https://api.github.com/repos/${RELEASE_REPO}/releases/latest`;
const RELEASE_PAGE = `https://github.com/${RELEASE_REPO}/releases`;
const UPDATE_ALARM = 'updateCheck';
const UPDATE_CHECK_MIN_MS = 12 * 3600e3;   // 自動檢查最多每 12 小時一次
let updateCheckPromise = null;

async function getUpdate() { return (await chrome.storage.local.get('update')).update || {}; }
async function setUpdate(patch) {
  const u = { ...(await getUpdate()), ...patch };
  await chrome.storage.local.set({ update: u });
  return u;
}

// 目前安裝的版本是否比 Release 舊（使用者自己更新過也會立刻反映）
function updateAvailable(u) {
  return !!(u?.latest && u.skipped !== u.latest &&
    Core?.isNewerVersion?.(u.latest, chrome.runtime.getManifest().version));
}

function checkUpdate(force = false) {
  if (updateCheckPromise) return updateCheckPromise;
  updateCheckPromise = (async () => {
    const u = await getUpdate();
    const { settings } = await chrome.storage.local.get('settings');
    if (!force && settings?.updateCheck === false) return u;
    if (!force && Date.now() - (u.lastTryAt || 0) < UPDATE_CHECK_MIN_MS) return u;

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const r = await fetch(RELEASE_API, { signal: ctrl.signal, headers: { Accept: 'application/vnd.github+json' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const rel = await r.json();
      const latest = String(rel?.tag_name || rel?.name || '').trim();
      if (!latest) throw new Error('Release 沒有版本標籤');
      return await setUpdate({
        latest,
        url: rel.html_url || RELEASE_PAGE,
        name: rel.name || '',
        notes: String(rel.body || '').slice(0, 4000),
        publishedAt: rel.published_at || null,
        checkedAt: Date.now(), lastTryAt: Date.now(), error: null
      });
    } catch (e) {
      // 離線、速率限制或 API 變動時保留上次成功的結果，只記下錯誤
      return await setUpdate({
        lastTryAt: Date.now(),
        error: e?.name === 'AbortError' ? '連線逾時' : String(e?.message || e)
      });
    } finally { clearTimeout(timer); }
  })().finally(() => { updateCheckPromise = null; });
  return updateCheckPromise;
}

/* ───────────── 安裝引導 / 權限提示 ───────────── */
const WELCOME = chrome.runtime.getURL('welcome.html');

chrome.runtime.onInstalled.addListener(async () => {
  const s = await getSetup();
  if (!s.welcomed) { await setSetup({ welcomed: true }); openSetup(); } // 全新安裝或更新後第一次：打開設定引導
  checkUpdate();   // 尊重「自動檢查」設定；手動檢查才用 force
  refreshBadge();
});
chrome.runtime.onStartup.addListener(() => { checkUpdate(); refreshBadge(); });
chrome.storage.onChanged.addListener((ch, area) => {
  if (area === 'local' && (ch.setup || ch.update)) refreshBadge();
});
chrome.alarms.onAlarm.addListener(a => { if (a?.name === UPDATE_ALARM) checkUpdate(); });
// 已存在就不要重建：每次 service worker 啟動都 create 會把 12 小時的計時重設，永遠等不到。
try {
  chrome.alarms.get(UPDATE_ALARM, a => {
    if (!a) chrome.alarms.create(UPDATE_ALARM, { periodInMinutes: 12 * 60 });
  });
} catch {}

async function getSetup() { return (await chrome.storage.local.get('setup')).setup || {}; }
async function setSetup(patch) {
  const s = { ...(await getSetup()), ...patch };
  await chrome.storage.local.set({ setup: s });
  return s;
}

// 還需要設定時顯示橘色「!」；有新版本時顯示藍色「↑」（只提示，不下載）
async function refreshBadge() {
  const s = await getSetup();
  const need = s.autoplay === false && !s.dismissed;
  const u = await getUpdate();
  const upd = updateAvailable(u);
  await chrome.action.setBadgeText({ text: need ? '!' : upd ? '↑' : '' });
  if (need) await chrome.action.setBadgeBackgroundColor({ color: '#e0a100' });
  else if (upd) await chrome.action.setBadgeBackgroundColor({ color: '#2f6df6' });
  await chrome.action.setTitle({
    title: need ? 'Auto Loudness：還差一步設定，點我完成'
      : upd ? `Auto Loudness：有新版本 v${String(u.latest).replace(/^v/i, '')} 可更新`
      : 'Auto Loudness'
  });
}

function openSetup(step) {
  return chrome.tabs.create({ url: WELCOME + (step ? `#${step}` : '') });
}

// 主動檢測瀏覽器是否已允許「不需點擊」自動啟動音訊：開一個背景分頁，讓內容腳本回報後立刻關掉
async function checkAutoplay() {
  const before = (await getSetup()).ts || 0;
  await setSetup({ force: true });
  const tab = await chrome.tabs.create({ url: 'https://example.com/', active: false });
  const result = await new Promise(resolve => {
    let timer = 0;
    const listener = (ch, area) => {
      const n = ch.setup?.newValue;
      if (area === 'local' && n && (n.ts || 0) > before) done(n.autoplay);
    };
    const done = v => { clearTimeout(timer); chrome.storage.onChanged.removeListener(listener); resolve(v); };
    timer = setTimeout(() => done(null), 8000);
    chrome.storage.onChanged.addListener(listener);
  });
  try { await chrome.tabs.remove(tab.id); } catch {}
  await setSetup({ force: false });
  return result;
}

// 影片正在等待互動時，最多每 6 小時溫和提醒一次
async function handleNeedSetup(sender) {
  const s = await getSetup();
  if (s.autoplay === true || s.dismissed || !sender.tab?.id) return;
  if (Date.now() - (s.toastAt || 0) < 6 * 3600e3) return;
  await setSetup({ toastAt: Date.now() });
  try { await chrome.tabs.sendMessage(sender.tab.id, { type: 'showSetupToast' }, { frameId: 0 }); } catch {}
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg?.type) {
    case 'autoplayState':
      (async () => {
        const s = await getSetup();
        if (s.force || s.autoplay !== msg.ok || Date.now() - (s.ts || 0) > 3600e3) {
          await setSetup({ autoplay: !!msg.ok, ts: Date.now(), force: false });
        }
        sendResponse(true);
      })();
      return true;
    case 'needSetup':
      handleNeedSetup(sender).finally(() => sendResponse(true));
      return true;
    case 'openSetup':
      openSetup(msg.step).finally(() => sendResponse(true));
      return true;
    case 'checkAutoplay':
      checkAutoplay().then(sendResponse, () => sendResponse(null));
      return true;
    case 'dismissSetup':
      setSetup({ dismissed: true }).then(() => sendResponse(true));
      return true;
    case 'checkUpdate':
      checkUpdate(!!msg.force).then(sendResponse, () => sendResponse(null));
      return true;
  }
});
