# AGENTS.md — Auto Loudness（Chrome MV3 擴充功能）

給之後接手的 AI agent / 開發者看的專案說明。先讀「產品原則」與「已知限制」，再動程式。

## 這是什麼
瀏覽器內的**自動響度標準化**擴充功能：影片一開始就把音量調到使用者覺得舒服的程度，之後整支影片不再變動。
解決的痛點：有些影片特別大聲要手動調小，看下一支又太小聲要調大。
作者（Sid）主要使用的網站是 **B站（bilibili.com）**；Chrome 版本 158、Windows。

## 產品原則（決策依據，不要違背）
1. **開頭校準、之後鎖定**：約 3 秒內校準完就鎖定增益。使用者明確表示「播放中持續調整會變成干擾」。例外：①「護欄」（相對鎖定增益只往下壓、有冷卻時間，可緩慢回補到鎖定值為止，可關閉）；②每支影片最多一次、約 30 秒時、僅在估計誤差 ≥ 6 dB 且偏小聲時的緩慢修正（τ=5 秒）。
2. **目標響度由使用者掌控**：可用「音量測試」頁找出舒服的音量，或直接輸入數值；預設才是自動推算。
3. **盡量全自動，需要權限／設定時要主動、便捷地引導**（引導頁、工具列徽章、頁內提醒、一鍵腳本、即時檢測）。
4. **越用越貼合**：從使用者調整音量的行為學習，而且要透明（彈窗顯示基準、偏移、觀察進度）。
5. 介面與註解使用**繁體中文**；零外部依賴、無建置步驟；除了選用的 LLM 與版本更新檢查（只查 GitHub Releases）之外不連網；學習資料只存在本機。

## 檔案地圖
| 檔案 | 用途 |
|---|---|
| `manifest.json` | MV3；權限只有 `storage` + `alarms` + `<all_urls>`（`alarms` 用於定期檢查新版本；沒有 `update_url`，Chrome 不會自動更新）；兩個 content script：`mainworld.js`（`world:"MAIN"`，先跑）與 `core.js`+`content.js`（隔離世界），皆 `document_start`、`all_frames` |
| `mainworld.js` | **MAIN world 相容補丁**：攔截 `AudioContext.prototype.createMediaElementSource`，元素已被接走時回傳同 context 的**靜音替代節點**（gain 0），避免網站自己的音訊程式擲例外而卡死播放器 |
| `core.js` | **純邏輯核心**（無瀏覽器 API）：響度計算（`gatedLufs` 給護欄、`medianLufs` 給校準用、`histMedianLufs` 供 30 秒一次性偏小聲修正）、學習權重（`LEARN_IMPLICIT_STEP` 隱式步長 0.5）、目標響度、增益公式（`targetGain`／校準用的 `calGain`）、護欄回補（`guardRecover`）、場景評分與防抖動、漸變數學、版本比較（`compareVersions`/`isNewerVersion`）、輸出裝置設定檔（`DEVICES`/`deviceOf`/`targetForDevice`/`modelForDevice`/`deviceModelRef`/`resolveTargetForDevice`）、換片看門狗用的網址鍵（`pageKey`）與播放頁判斷（`isWatchUrl`）。瀏覽器掛在 `globalThis.ALCore`，Node 用 `require` 取用 |
| `content.js` | **核心**，單一 IIFE（約 1200 行）：量測、校準、學習、場景辨識、接管媒體元素、`devicechange` 偵測與一鍵切換提醒、換片看門狗、彈窗/提醒訊息；純邏輯一律取用 `core.js` |
| `background.js` | service worker：選用的 LLM 場景分類、安裝引導、工具列徽章、自動播放檢測、版本更新檢查（只提醒，不自動更新／下載） |
| `ui.css` / `ui.js` | **共用設計系統**：色彩/圓角/間距/字階/狀態色 token、深色淺色、四個頁面共用；含刻度尺、增益條、進度條的繪製工具 |
| `popup.html/js` | 工具列彈窗：即時狀態、**「為什麼是這個音量？」目標分解**、這支太大聲/太小聲、**連續同方向調整→建議目標一鍵套用**、**現在用什麼聽（喇叭／耳機，再點一次可取消指定）**、網站開關、場景固定、護欄開關、重設、新版本提醒、贊助連結；明確說明未生效原因（`occupied`/`gesture`/`unsupported`/`paused`/`nomedia`） |
| `welcome.html/js` | 設定引導頁（首次安裝/更新自動開啟）：① 自動啟動 ② 釘選 ③ 舒適音量 ④ 無痕 ⑤ 進階 |
| `calibrate.html/js` | **音量測試**頁：播放測試音（`sounds/` 有真實錄音就用，沒有才用合成音），讓使用者調到舒服的音量並存成目標（存到目前指定的輸出裝置；頁面已載入 `core.js`） |
| `options.html/js` | 進階設定：停用網站、場景固定、目標響度（含「開啟音量測試」按鈕；目標寫入目前選定的輸出裝置，未指定時寫共用 `settings.target`）、**輸出裝置（喇叭／耳機／未指定＋提醒開關）**、LLM（Ollama / OpenAI 相容）、檢視學到的資料、版本與更新、贊助連結 |
| `icons/` | 16/32/48/128 PNG（用純 Python 繪製，均衡器長條圖樣） |
| `sounds/` | 音量測試用的真實錄音（`voice.ogg` 等人聲、`game.ogg` 爆炸；找不到就用合成音）。要換成自己的錄音看 `sounds/README.md` |
| `tests/core.test.js` | **測試腳本**（Node、零外部依賴）：`node tests/core.test.js`。覆蓋響度計算、學習權重與限幅（含隱式步長 0.5）、目標響度推算、場景防抖動、漸變數學、護欄回補、版本比較、輸出裝置設定檔（隔離、種子、目標覆蓋）、換片看門狗網址鍵 `pageKey` 與播放頁判斷 `isWatchUrl` |
| `tests/sound-check.js` | 音量測試三個合成音的健全性檢查：`node tests/sound-check.js`（零外部依賴，直接從 `calibrate.js` 抽 `genSpeech/genMusic/genAction` 來跑）。輸出峰值／RMS／波峰因數／DC／過零率／諧波性／頻譜質心／近似 LUFS，並把 WAV 寫到 `%TEMP%` 方便試聽 |

## 音訊處理（content.js）
訊號鏈：`media element → MediaElementSource → GainNode(AGC) → WaveShaper(軟限幅) → destination`

量測分支（不影響輸出）：`src → 雙聲道升混 GainNode(explicit 2, speakers) → highpass 38.13Hz → highshelf 1681.97Hz +4dB → ChannelSplitter → 左/右 Analyser(fft 16384)`；另有 `sAn`（fft 4096）供頻譜特徵。

- **響度**：K 加權 → 每 100ms 一個區塊的均方（**左右聲道功率相加**，BS.1770 做法）→ 絕對門檻 -70 LUFS、相對門檻 -10 dB（`gatedLufs`，護欄用）。校準階段改用 `medianLufs`：只看有效（> -50 LUFS）區塊取中位數（dB 域），避免短促大聲塊把平均值拉高、相對門檻反而排除正片（0.5 秒片頭音效會讓 `gatedLufs` 偏差 12 dB 以上）。區塊先除以 `v²`（網站元素音量），得到「內容本身」的響度。
- **計時**：全域 `setInterval(150ms)` 遍歷 `active` 引擎；用 `ctx.currentTime` 差補算漏掉的樣本，分頁被節流也不會漏。
- **增益公式**：`g = clamp(O − C, −cut, +boost) − 20·log10(v0)`。`O` 是目標響度，`C` 是內容響度，`v0` 是**這支影片第一次真的有聲音時**的網站音量（固定基準；靜音期間不記，避免開聲時被當成猛調大 → 爆音）。輸出 = `O + 20·log10(v/v0)`，所以網站音量鍵是**相對調整**，不會和 AGC 對抗，也不會被換場景／重算增益時還原。`vC` 則是「已認可的目前音量」，只用來算學習用的 dB 差。
  **例外（防炸耳）**：近 1.5 秒內沒有使用者操作（pointer/key/wheel）卻發生音量變化，代表是**網站自己改的**（TikTok／抖音的自動音量、廣告）→ 直接重新定基準（`v0 = vC = v`），輸出不受影響、也不學習；只有使用者操作造成的音量變化才是「相對調整」。鎖定後由 `holdOutputOnSiteVol()` 立刻重算增益（網站調大 → τ=`GUARD_FAST_TAU` 快速壓回；調小 → τ=`GUARD_TAU` 較慢補回），所以網站自己 +20 dB 不會變成爆音、-20 dB 也不會突然變小聲；補償的目標增益已在安全位置時，護欄不佔用冷卻（`duck < 0.05` 直接略過）。
- **平順漸變**：所有增益變更都經過 `rampTo()`（`GainNode.gain.setTargetAtTime`），以時間常數往目標逼近：降增益用場景的 `tauDown`（快，怕太吵）、升增益用 `tauUp`（慢，怕突然變大聲）；一般護欄 0.6 秒、即時護欄 0.12 秒、彈窗回饋 0.25 秒。`this.gT`＝目標增益、`this.g`＝實際套用值（每 150ms 從 `gain.gain.value` 讀回）。
- **階段**（`this.phase`）：
  1. `calibrating`：新影片開始時**立即**以 `START_DB=-9` 起步（建構子 `gain.value = db2lin(START_DB)`；換片 `reset()` 用 `cancelScheduledValues` + `setValueAtTime` 直接到位，不再從 0 dB 滑落），避免大聲開場前幾拍沒被保護；≥3 個區塊（0.3 秒）後給第一次估計（tc 0.25），之後小幅修正（tc 1.0）；**校準期間內容增益最多只加 `CAL_BOOST_MAX=6` dB**（片頭淡入／靜音容易被誤估成「很小聲」，猛加會炸耳）。這個上限只限制「內容增益」（`calGain()`），網站小音量的補償 `−vTerm` 全額保留（以前直接把總增益 `min(want, 6)` 會讓低網站音量時補償被吃掉）。估計量用 `medianLufs`；累積 `CAL_BLOCKS=30` 個有效區塊（> -50 LUFS，約 3 秒）後鎖定（聲音零碎時 `CAL_MAX_MS=15s` 且 ≥10 個也鎖）；**刻意不縮短**：1 秒大聲片頭在 3 秒窗只占 1/3，中位數仍會選正片，縮到 1.8 秒就會鎖在片頭（整片偏小聲 16 dB）。鎖定時記下 `estC = Cs + bias`，以 `CAL_LOCK_TAU=1.0` 秒平滑補上被上限壓住的增益，並**清空 `this.blocks`**（避免片頭音效／爆音留在護欄滾動窗造成誤觸；副作用是 `audioFeatures()` 要再 4 秒才可用，場景音訊特徵晚一輪評估）。已知限制與 T7 修正：≥2 秒的大聲片頭仍會主導鎖定中位數，整片偏小聲；鎖定後約 30 秒（`histN >= 300`、`histMedianLufs` 直方圖中位數）時，若中位數比鎖定估計 `estC` 安靜 ≥ 6 dB（`diff <= -6`）、非直播、非影片記憶、使用者鎖定後未調音量／nudge 且最近 3 秒沒調音量，每支影片最多一次把 `estC` 換成中位數、`calC` 保留原值（`finalize()` 仍學得到原始片頭偏差），以 τ=5 秒緩慢 `rampTo(gainTargetFor(estC))`、增幅上限 +12 dB、`gOff` 不變（`this.corrected`，`reset()` 清除）；只有偏小聲才修正，偏大聲交給護欄。<1 秒的片頭音效會被中位數濾掉，約 4–5 秒內到位。
  2. `locked`：增益不再隨音量起伏漂移。鎖定當下記下 `lockScene`：之後 `gainTargetFor`／護欄的 `over`／回補都用 `lockScene` 的 `SCENES[...]`（`boost/cut`）與鎖定時算出的 `this.O`；場景切換（`setScene`）仍更新 `this.scene`（彈窗顯示與學習歸屬）與 `shaper.curve`，但不改 `this.O`、不 `rampTo`。`retarget()`（使用者改目標／學到新偏移）仍可讓已鎖定影片平順移動。**護欄**（`settings.guard=false` 可關，相對鎖定增益只降不升，可緩慢回補到鎖定值為止；下壓量記在 `this.gOff`，換場景不會被還原）分兩級；判斷式看的是實際輸出超出目標多少 `Cs + g + vTerm − O`，**不可加 `bias`**（鎖定增益已用 `estC = calC + bias` 算進去，再加會互相抵銷：`bias=-8` 時 +8 dB 突發完全不會觸發，`bias=+8` 時正常內容誤觸）；下壓量改用**目標增益 `gT`** 計算（`Cs + gT + vTerm − O`），漸變中 `g` 還沒到位才不會少壓：
     - 即時護欄（防炸耳）：短窗約 1 秒超出目標 `GUARD_FAST_DB=7` dB → 立刻下壓 `min(overGT − 2, 12)` dB（tc `GUARD_FAST_TAU=0.12` 秒）、冷卻 1.5 秒、使用者剛調音量 0.8 秒內不動作。
     - 一般護欄：3 秒長窗超出 `GUARD_DB=9` dB → 下壓 `overT − 3` dB（tc `GUARD_TAU=0.6` 秒）、冷卻 5 秒、使用者剛調音量 3 秒內不動作。
     - 護欄回補（`core.js` 的 `guardRecover`）：距上次護欄觸發滿 8 秒、且目前內容相對鎖定估計的偏大 `drift = gatedLufs(blocks,30) − estC` 不超過 `GUARD_DB/2 = 4.5` dB 時，每秒最多回補 1 dB（`gOff + 1·dtSec`，tc 1.0 秒），上限 0——**絕不讓增益高於鎖定當下**；距使用者上次調音量 ≥3 秒才回補。與護欄門檻（7/9 dB）之間有遲滯，不會來回觸發。
- **軟限幅**：`WaveShaper` 曲線，線性到 `knee` 後以 tanh 收斂到 0.97。**不用 `DynamicsCompressorNode`**（Chrome 的自動補償增益會破壞響度校準）。
- **場景**（`SCENES`）：`speech / action / music / short`，各有 `cut/boost`（speech 15/12、action 18/9、music 10/6、short 15/12）與 `knee`。`tauDown/tauUp` 仍用於 `rampTo()` 未指定時間常數時的預設值（見 `gainTau()`，降快升慢）；`SCENES.o` 目前不使用。鎖定後場景切換不再改變增益（見「階段／locked」）。
- **接管條件**（`maybeHook`）：元素在播放、未靜音、`canHook`（blob/同源/有 `crossorigin` 才行，**跨來源無 CORS 會整個變靜音**）、網站未停用、且 `audioReady()`。
- **接管的前提（2026-12-16 修）**：`createMediaElementSource()` 不可逆，元素一旦接上就由我們的 AudioContext 決定聲音與播放。實測 Chrome 158：**context 沒在 running 就接管 → 影片永遠不會前進，之後網站換 src 也永遠載不進來（readyState 停在 0），播放器整個卡死**。所以現在 `audioReady()` 只認 `ctx.state === 'running'`（`content.js:749`），「使用者有互動過」不再當放行條件；`ensureCtxRunning()`（`content.js:223`）負責真的把 context 拉起來，失敗就**不接管**、等下一次手勢。
- **與網站自己的音訊程式衝突（2026-12-16 修：B站換片卡死的真正原因）**：B站播放器內建「響度正規化」（`core.41b213bc.js` 的 `audioEffect`），也會對同一個 `<video>` 呼叫 `createMediaElementSource`。若我們先接管，B站這次呼叫會擲 `InvalidStateError: HTMLMediaElement already connected previously to a different MediaElementSourceNode`。它的 `getAudioContext()` 是**先設好 `this.audioCtx` 才呼叫** `createMediaElementSource`，所以例外一擲就留下「`audioCtx` 有了、`source`/`gain` 沒有」的半初始化狀態；之後每次觸發都在 `startLoudness`（`this.source.connectingEffect`）再擲一次，換片銷毀舊播放器時再走 `onDispose → turnOffLoudnessNormalization → setGain → this.gain.gain` 又擲一次 → 舊播放器銷毀中斷、新播放器接不上：**停在舊影片、畫面全黑、整頁像死掉**（2026-12-16 實際重現：URL 換了但標題／留言還是舊的，`rs=0`，舊元素 `emptied`）。
  解法：`mainworld.js`（MAIN world、`document_start`、最先載入）先攔截 `createMediaElementSource`，**只有原本會擲 `InvalidStateError`** 時改回一個同 context 的 `GainNode`（`gain = 0`）給網站用。這樣網站的音訊圖能正常建立也能正常銷毀，而且它拿到的是靜音 → 它自己的響度正規化不會和本擴充互相打架，實際聲音仍由本擴充輸出。其他錯誤照原樣往外拋，不掩蓋真正的問題。修好後同一分頁換片實測恢復正常（標題更新、新影片自動播放）。順序反過來（網站先接走元素）時，我們的 `Engine` 建構會擲例外並 `skip`，不會卡死，只是那支影片沒有本擴充的處理。
- **看住 context（2026-12-16 修）**：`ctx.onstatechange`（`content.js:207`）＋ 全域迴圈重試會在被暫停時立刻 resume（背景分頁、音訊不可聽、裝置被搶都會被 Chrome 暫停）。
- **自癒（2026-12-16 修，3.1.2 分級）**：`Engine.healCheck()` 偵測「元素不再前進」，且確認是 context 中途被暫停造成的才動作。**分兩級，盡量不動網站的載入狀態**（外部 `el.load()` 會把網站播放器的緩衝／進度打掉重來，對 B站 這類自己管理狀態的播放器可能再造成一次狀態錯亂）：
  1. 停滯 ≥3 秒 → 只 `el.play()` 推一下（原本在播才推），完全不碰載入；
  2. 再等 6 秒仍不動 → 只有元素**真的什麼都沒載入**（`readyState === 0`）才 `el.load()`（每支影片一次）；`readyState > 0` 但不前進就只記一筆 `heal:`，不亂動網站。
  換片時（`reset()`）自癒狀態（`lastCt / stallSince / sawCtxDown / reloadTried / healStage`）會歸零，否則上一支用掉的「最後手段」會讓下一支無法自癒。
- **接管競態的可見性（3.1.2）**：網站自己的音訊程式先接走元素時（`Engine` 建構擲 `InvalidStateError`），記 `skipReason='occupied'`，`status` 會回 `{skip:'occupied'}`，彈窗顯示「網站自己接管了音訊…重新整理本頁會再試一次」——不再只是「沒反應」。
- **診斷**：任一分頁 Console 打 `__ALD()`（`content.js:1019`）可看 context 狀態與每個媒體元素的階段／增益／是否卡住；`status` 訊息新增 additive 欄位 `diag`（`content.js:1004`）。事件掛在 document 與 open shadow root（capture）；MutationObserver 排程 600ms 批次檢查。
- **換片**：`loadedmetadata`/`emptied` → `reset()`（先 `finalize()` 舊片；並立即把增益設回 `START_DB=-9`，不等漸變）；播完後重播也會 `reset()`。
- **直播不學習（2026-12-17）**：`el.duration === Infinity` → `this.isLive = true`（`tryMem()`，另監聽 `durationchange` 重判；`reset()` 歸零）。直播音量忽大忽小（聊天、進場音效、BGM 輪播），所以 `afterLock()` 不記錄習慣基準、`finalize()` 不學 `model.bias`／不寫影片記憶（`vm` 本來就要求有限時長）；使用者的 `nudge`／音量鍵仍照常學習。`afterLock()` 的手動目標判斷改為 `targetParts(this.scene).manual`（才會正確看目前裝置的目標）。
- **換片看門狗（2026-12-17，誤觸修正）**：SPA 網址換了但標題與影片還停在上一支（B站換片卡死那類）時的最後安全網。`history.pushState/replaceState/popstate` 與全域計時器都會呼叫 `wdArm()`／`wdCheck(now)`：用 `core.js` 的 `pageKey(href)` 比較網址（忽略 hash 與追蹤參數 `spm_id_from`/`vd_source`/`t` 等，只留路徑與 `v/bvid/p/id/list`）。**啟動條件**：換頁前有正在播放（`active` 內未暫停）的引擎、且新網址是影片播放頁（`isWatchUrl`：B站 `/video/`、`/bangumi/play/`、YouTube `/watch`、`/shorts/`、或帶 `v`/`bvid` 參數等；導到首頁／搜尋／訊息不啟動）。若 10 秒（`WD_DELAY`）內 `document.title` 沒變、沒出現新的 `currentSrc/src`、沒有新播放器在播、引擎元素還在畫面上，**且舊影片到截止前已不再前進**（每 150ms 記錄舊元素 `currentTime` 是否在動，最後 1.5 秒內有動就代表只是網址先變／播放器留在原位／迷你播放器 → 不提示）→ `showWatchdogToast()`（右下角 shadow DOM，`#__autoLoudnessWd`：「頁面好像沒有換過去」[重新整理][先不要]），**只在使用者按下才 `location.reload()`，絕不自動重載**；同一網址只提醒一次、每分鐘最多一次（`WD_GAP`）。標題變了、出現新影片來源、新播放器在播、或播放器被移除都會自動解除。只在 top frame 啟動與顯示。教訓：B站 正常換片時網址會先變、舊影片還會繼續播一段時間而標題沒馬上換，舊版只看「標題＋來源沒變 7 秒」導致幾乎每次換片都誤觸；因此必須確認舊影片真的停住。未在真實卡死情境重現驗證（單元測試驗 `pageKey`/`isWatchUrl`；手動可在頁面 pushState 到另一個影片網址但不改標題、也不換影片來觸發）。

## 目標響度怎麼算（`targetLufs(scene)`）
`O = clamp(base + REL[scene] + offsets, −30, −8)`
- `base`：`settings.target.mode==='manual'` 時用 `settings.target.base`；否則用該網站的「習慣基準」`model.base[host].v`（前 3～6 支影片，**在使用者第一次手動調整之前**，取「內容響度 + 網站音量 dB − REL」的中位數，限 -28..-9）；都沒有就用 `DEFAULT_BASE=-16`。
- `REL = {speech:0, action:-2, music:+1, short:0}`；手動模式可被 `settings.target.rel[scene]` 覆蓋。
- `offsets`（`settings.learn===false` 時為 0）：`model.g`（全站）+ `s[scene]` + `p[day|night]` + `h[host]` + `hs[host|scene]`。

## 輸出裝置（喇叭／耳機）— 2026-12-17 新增
**能不能「智慧判定」？不行，別再找 API**：實測 Chrome 158（`navigator.mediaDevices.enumerateDevices()`）沒有麥克風權限時，只回一組空標籤、空 `deviceId` 的預設音訊輸入＋輸出（永遠是 1+1，插拔不會變）；`AudioContext.sinkId` 只回 `""`（預設）或你設過的值；`navigator.mediaDevices.selectAudioOutput()` **不存在**。瀏覽器不告訴網頁「現在預設輸出是哪一個」，所以無法得知是耳機還是喇叭。能自動得知的只有 **`devicechange` 事件**（裝置加入／移除：插耳機、拔耳機、接藍芽、外接螢幕…），這個不需要任何權限。
因此做法是「**偵測到變動 → 一鍵確認 → 分開記住**」：
- `content.js`：`watchDevices()` 監聽 `navigator.mediaDevices.addEventListener('devicechange')`，記 `deviceChangedAt`；若這個 frame 有正在播放的引擎、`settings.device.prompt !== false`、30 秒內沒跳過 → `showDeviceToast()`（右下角 shadow DOM 小卡：「耳機／喇叭／先不用／不再提醒」，`#__autoLoudnessDev`）。點選 → `setDevice(key)` 寫 `settings.device.cur`／`at`（經 storage.onChanged → `retarget()` 立即套用）。「不再提醒」寫 `settings.device.prompt=false`。**不要求麥克風權限、不讀裝置名稱**。注意 `devicechange` 也可能來自無關的裝置（麥克風、相機），所以只在播放中才提示、有頻率限制。
- 設定檔：`settings.device = { cur: 'default'|'speaker'|'headphone', at, prompt, targets{key:{mode,base,rel,at}} }`。`core.js` 的純邏輯：`deviceOf(settings)`（未知值→`default`）、`targetForDevice(settings, dev)`（裝置自己的手動目標，沒設過沿用 `settings.target`）、`settingsForDevice()`、`modelForDevice(model, dev)`（有 `model.dev[dev]` 就展開覆蓋頂層學習欄位，保留 `bias`/`vm`）、`deviceModelRef(model, dev)`（可寫：不存在就用 `seedDeviceModel` 從頂層複製一份獨立副本）、`resolveTargetForDevice()`。
- **分開記住的東西**：目標响度（手動模式：音量測試頁存進 `settings.device.targets[dev]`；`default` 仍是 `settings.target`）、學習資料（`model.dev[dev] = {g,s,p,h,hs,n,base}`；`default`／未指定仍是頂層 `model`）。**共用**：`bias`（片頭偏差，內容屬性）、`vm`（影片記憶，內容屬性）。`content.js` 的 `learn()`/`recordBaseline()` 用 `deviceModelRef`；`targetParts()` 用 `resolveTargetForDevice`；`pruneModel` 也會清 `model.dev` 各設定檔。第一次切到耳機／喇叭時從「共用」資料（頂層）長出新副本，不是從另一個裝置，兩者互不影響。
- 介面：彈窗獨立卡片「現在用什麼聽」[🔈 喇叭][🎧 耳機]（未指定時兩者都不亮），`devNote` 會在使用者沒確認過的最新 `deviceChangedAt > settings.device.at` 時顯示「偵測到輸出裝置剛變動…」；選項頁第 4 區塊（含「未指定」與提醒開關）；音量測試頁存到目前裝置並在說明顯示目前裝置；引導頁文字有提醒。
- `status` 新增 additive 欄位：`device`、`deviceChangedAt`；`learnN`、`offsets`、`base*`、`manual` 現在都是**目前裝置**的值。`diagSnapshot()` 也有 `device`。
- 未實測（需真人插拔硬體）：`devicechange` 在 Windows 實機插拔耳機時 Chrome 158 是否每次都觸發、桌機 `AudioContext` 有沒有分開；若某裝置切換不觸發事件，使用者仍可在彈窗手動切。

## 學習（隱式 + 顯式）
- **隱式**：網站音量改變（起始 2 秒 settle 期間忽略；停手 700ms 才結算；靜音不學）→ `learn(scene, deltaDb * LEARN_IMPLICIT_STEP, 0)`，步長 `LEARN_IMPLICIT_STEP = 0.5`（補償校準誤差為主，只把一半寫進目標），且不套用連續調整放大（`streak = 0`）；`volStreak` 仍照常累計供彈窗「建議目標」使用。權重 `W = {g:.30, s:.15, p:.10, h:.20, hs:.25}`，每層限 ±10；單次 ±12 限幅，超過 8 dB 只學 60%。
- **顯式**：彈窗「這支太大聲/太小聲」→ `Engine.nudge(±2)`：立即調整當前增益並學習，**不動網站音量**；維持步長 1 與 `streak` 放大（明確表態不縮減）。`nudge` 也會累計 `volStreak`（同方向、120 秒內），和網站音量鍵共用同一套連續調整次數。
- 彈窗的**建議目標**：`volStreak >= 3` 且非手動目標、學習開啟時，顯示「連續 N 次往大聲／小聲調 → 把目標從 X 改成 Y？」（步進 `min(3, round(N/2))`，對齊 0.5 dB，限制 −30..−8）；按「套用」是把差值當成一次 `nudge {db}` 送出（同情境 5 層權重和為 1，目標恰好移動該差值）；套用後 30 秒內不再顯示。
- 第一次調整會把該網站的 `base` 標記 `frozen`（習慣基準不再更新）。
- **片頭偏差**：播放時用 140 格直方圖（0.5 dB/格）被動量測整支影片；`finalize()` 時學 `model.bias[host]`（EMA，限 ±8，樣本 = 全片響度 − 鎖定時估計），下次校準先修正。至少 30 秒才算數。
- **影片記憶**：`model.vm[videoKey()] = {c, d}`（全片響度、時長，上限 200）；時長吻合（±2 秒）且 ≥60 秒的影片重看時，在 metadata 載入後**立刻鎖定**，不用校準。`videoKey` = 主機 + 路徑 + 少數參數（`v/p/bvid/id`）。
- **版本遷移**：`model.v` ≠ 2 時，`core.js` 的 `migrateModel()` 清除 `base/bias/vm`（含 `model.dev` 各裝置殘留，量測方式改為雙聲道功率相加），保留偏移。

## 場景辨識
`metaScores`（標題/頻道/標籤的正規表達式，含簡體；網址主機判斷；`/shorts`、`/reels`、時長 < 75 秒 → short）+ 音訊特徵（人聲頻段比例、低頻比例、停頓比例、響度起伏；約 4 秒後才有）。每 5 秒評估，領先 0.8 分（剛切換過 30 秒內需 1.2 分）且連續兩次勝出才切換。可選 LLM（`background.js`，Ollama 需 `OLLAMA_ORIGINS=chrome-extension://*`）；只送主機/標題/頻道，結果快取 300 筆。`settings.siteScene[host]` 可固定場景（+100 分）。B站 選擇器 2026-12-17 用真實 Chrome 實測（`BV1XFCUzUE77`）：`#viewbox_report h1`／`h1.video-title` 標題✓、`.up-name` UP 主✓、`.tag-link`／`.video-tag-container a` 標籤✓、`meta og:description`✓。B站目前沒有實際影片簡介文字放在 `.video-desc*`（`.video-desc-container`、`.basic-desc-info` 容器存在但空的）；`.up-description` 是 UP 主簽名不是影片簡介，**不要**放進 `SEL.desc`。`SEL.desc` 仍保留舊選擇器與新容器作為後備。

## 儲存結構（`chrome.storage.local`）
```
settings: { disabledHosts[], siteScene{host:scene}, guard(bool,預設開), learn(bool,預設開),
            updateCheck(bool,預設開), llm{enabled,provider,endpoint,model,apiKey},
            target{mode:'manual'|'auto', base, rel{music,action}, at},
            device{ cur:'default'|'speaker'|'headphone', at, prompt(bool,預設開),
                    targets{speaker|headphone:{mode,base,rel,at}} } }
model:    { v:2, g, s{}, p{}, h{}, hs{}, n, seedN, seedG(舊), base{host:{xs[],v,frozen}}, bias{host},
            biasN{host}, vm{key:{c,d}},
            dev{speaker|headphone:{g,s{},p{},h{},hs{},n,base{host:{xs[],v,frozen}}}} }
          // dev：裝置專屬學習資料（第一次切到該裝置時從頂層複製）；未指定裝置時直接用頂層；bias/vm 共用
setup:    { autoplay(true|false|undefined), ts, force, dismissed, welcomed, toastAt }
update:   { latest, url, name, notes, publishedAt, checkedAt, lastTryAt, error, skipped }
          // latest 是 Release 的 tag；skipped 是使用者按「稍後」的版本（同版本不再提醒）
llmCache: { "host|title|channel": scene }
```
舊的 `prefs` 鍵已廢棄。

## 訊息協定
- content → background：`classify`、`autoplayState {ok}`、`needSetup`、`openSetup {step}`、`dismissDetup`（實際為 `dismissSetup`）
- popup → content（`tabs.sendMessage`；`tabs.sendMessage` 只回傳最先回應的 frame，所以所有 frame 都會回 `status`，但依優先序延遲：正在播的引擎立刻回 → 接管失敗（`skipReason`）60ms → 有影音但暫停 140ms → 沒有影音 260ms，避免 iframe 的 `nomedia` 和主畫面的正常狀態在彈窗輪詢時互相蓋掉而亂跳）：`status`、`nudge {db}`（只有正在播的 frame 會回 `nudge`）
- popup/welcome → background：`openSetup`、`checkAutoplay`、`dismissSetup`
- popup/options → background：`checkUpdate {force}`（回傳快取的 `update` 物件；`force` 供「立即檢查」按鈕使用）
- background → content（frameId 0）：`showSetupToast`

### `status` 回傳欄位（全部 additive；既有欄位的名稱與語意都不變）
基本狀態：`scene`(string) 目前場景、`target`(number) 目標響度 LUFS、`lufs`(number|null) 最近量到的內容響度、
`norm`(number) 校正量、`locked`(bool) 是否鎖定、`fromMemory`(bool) 是否命中影片記憶、
`disabled`(bool) 網站是否停用、`base`/`baseN`/`baseFrozen` 習慣基準與觀察進度、`targetBase`(number) 目標算式實際採用的基準（手動模式＝使用者指定值，自動模式＝習慣基準）、`manual`(bool) 是否手動指定目標。

增益與漸變：`gain`(number) 目前實際套用的增益 dB、`gainTarget`(number) 目標增益 dB、`ramping`(bool) 是否正在漸變。

學習與觀察進度：`offsets`(object) 各層偏移 `{g,s,p,h,hs,total}`、`rel`(number) 目前場景修正 dB（手動模式可被覆蓋）、`learnN`(number) 累計次數、`learnOn`(bool)、
`calProgress`(number) 校準進度 0..1、`calBlocks`(number) 有效區塊數、`baseProgress`(number) 習慣基準觀察進度 0..1。

場景判斷：`sceneConfidence`(number) 與第二名的分差、`sceneScores`(object) 各場景分數、`sceneSource`(string) forced/llm/auto、
`sceneSignals`(string[]) 判斷依據、`sceneSwitch`(object|null) 最近一次切換 `{from,to,at,reason,text,signals}`。

護欄與偏差：`guard`(object) `{enabled,cooldownMs,lastAt,offset,reason,over}`（`reason` 是中文說明，例如「內容比預期大聲 12.3 dB…」）、
`bias`(number) 片頭偏差 dB、`biasN`(number) 偏差樣本數、`biasConfidence`(number) 0..1 信賴度。

其他：`outputLufs`(number|null) 使用者實際聽到的響度、`memKey`(string|null) 命中的影片記憶 key、
`memLufs`(number|null) 記住的那支影片的整片響度、`memDuration`(number|null) 該片長度秒數、
`volStreak`(number) 同方向連續調整次數、`volStreakDir`(number) 方向（+1 往大聲、−1 往小聲，0 表示沒有）、`speed`(number) 播放速率。
彈窗的「未生效」狀態也是用 `status` 回 `{skip}` 表示，值有：`occupied`（網站先接管）、`gesture`（需要先點頁面才能啟動 context）、`unsupported`（跨來源無 CORS 等，`canHook` 失敗）、`paused`（有影音的引擎目前全部暫停／播完，或頁面有 `<video>/<audio>`）、`nomedia`（這個 frame 沒有影音）。所有 frame 都會回 `status`，但以延遲分優先序（正在播 0ms → `skipReason` 60ms → `paused` 140ms → `nomedia` 260ms），因為 `tabs.sendMessage` 只採最先回應的 frame。
`diagSnapshot()` 另有 `watchdog: { armed, key, sentAt }`。
輸出裝置（3.2.0）：`device`(string) 目前指定的裝置 `'default'|'speaker'|'headphone'`、`deviceChangedAt`(number) 本 frame 最近一次 `devicechange` 的時間戳（0=沒有）。上述 `learnN`/`offsets`/`base*`/`manual`/`target` 都是這台裝置的視圖。

### `nudge {db}` 的回應
`{ ok: true, gain, gainTarget, norm, outputLufs, ramping, target, scene }`
—— `ok` 沿用舊值；其餘是調整後的當下數值，讓彈窗可以直接接著做漸變動畫，不必等下一次輪詢。

## 自動播放限制（最容易誤會的地方）
- Chrome 規定：頁面沒被使用者互動過，**AudioContext 就無法啟動**；此時硬接管 `MediaElementSource` 會讓影片整支靜音。所以 `audioReady()` 在沒有互動時先試 `AudioContext.resume()`（400ms 競賽），失敗就延後到第一次互動（`gestureHandler`）。
- **`chrome://flags/#autoplay-policy` 已在 Chrome 早期版本移除**，`navigator.getAutoplayPolicy` 在 Chrome 158 **不存在**（已實測）。唯一的全自動解法是啟動參數 `--autoplay-policy=no-user-gesture-required`（或企業原則，未驗證是否涵蓋 AudioContext）。
- 引導頁提供「一鍵腳本」（`.bat`，只在 Chrome 捷徑加參數）與手動步驟；「立即檢測」會由 background 開一個 `example.com` 背景分頁，content script 在 `setup.force` 時實際探測並回報，隨後關閉分頁。
- 作者的電腦：工作列的 Chrome 捷徑已加參數；開始功能表那個需要系統管理員權限，**沒改**。瀏覽器自動化工具（browse）無法開 `chrome://` 頁面。

## 版本更新通知（只提醒，不自動更新／下載）
- `manifest.json` **沒有 `update_url`**：Chrome 不會自動更新這個未封裝擴充功能，也不會自動下載任何東西。這裡只查 GitHub Releases 的 `releases/latest`（`Sid-1996/auto-loudness`），用 `core.js` 的 `compareVersions`／`isNewerVersion` 比較 `tag_name` 與 `chrome.runtime.getManifest().version`。
- 檢查時機：安裝／更新後、瀏覽器啟動、`chrome.alarms` 每 12 小時、開啟彈窗或設定頁。自動檢查最多每 12 小時一次（`UPDATE_CHECK_MIN_MS`）；手動「立即檢查」不受限。`settings.updateCheck === false` 可關閉自動檢查。
- 結果存在 `update`：有新版本時工具列徽章顯示藍色「↑」（設定未完成的橘色「!」優先），彈窗頂端顯示新版本與 Release 連結。按「稍後」會記在 `update.skipped`，同一版本不再提醒。
- **不要**加 `update_url`、自動下載 ZIP 或自動覆寫檔案：使用者明確要求「不自動更新自動下載，讓使用者自己處理」。贊助連結（ECPAY／PayPal）在彈窗與選項頁底部，只是開啟網頁，不涉及任何上傳。

## 已知限制 / 風險
- **B站 已用真實瀏覽器實測**（2026-12-16：播放、校準、同分頁換片、B站 內建響度正規化衝突）。仍未實測：YouTube、鎖定準確度、護欄是否過早/過晚、音量測試的測試音（真實錄音與後備合成音）是否貼近真實影片。
- 假設 Chromium 的元素 `volume`/`muted` 會作用在 `MediaElementSource` 輸出之前；若不成立，音量鍵相對調整的邏輯要重寫。
- `createMediaElementSource` 無法撤銷；跨來源媒體在接管前就要排除（`canHook`）。
- **DRM／EME 媒體不接管**：`canHook(el)` 看到 `el.mediaKeys` 為真就回 false（`skipReason` 沿用 `'unsupported'`），避免受保護內容經 Web Audio 變靜音且無法復原。非 EME 站（`el.mediaKeys` 為 `null`）行為不變；實際 EME 站是否會靜音為推論，尚未實測。
- **順序反過來（網站先接走元素）**：本擴充的 `Engine` 會擲例外並 `skip` → 不會卡死，但那一支影片沒有本擴充的處理；3.1.2 起彈窗會說明「網站自己接管了音訊…重新整理本頁會再試一次」（`skip:'occupied'`）。
- **`mainworld.js` 需要 Chrome 111+**（MV3 `world:"MAIN"`）；它套用到所有網站，只影響「同一個元素被重複接管」這種原本就會擲例的情形。
- **MAIN world 腳本不會注入到已經開著的分頁**：重新載入擴充功能後，既有分頁要重新整理才會套用 `mainworld.js`。
- 沒有 AudioWorklet（很多網站 CSP 會擋），所以沒有前瞻式限幅，極短的爆音只靠軟限幅。
- **接管不可逆這件事仍然存在**：`createMediaElementSource()` 撤不掉。修法是「只在 context 真的 running 時接管 ＋ 看住 context ＋ 卡住時自癒 ＋ `mainworld.js` 讓網站自己的音訊程式不會被我們的接管弄壞」，不是「可以隨時取消接管」。
- **Chrome 對未封裝擴充功能會快取程式碼**：改完檔案必須到 `chrome://extensions` 按「重新載入」（或重開 Chrome）才會生效；單純重新整理分頁不會吃到新碼（已實測）。
- **輸出裝置無法自動判定「是耳機還是喇叭」**：瀏覽器不提供目前預設輸出的名稱／類型（實測 Chrome 158：無權限時 `enumerateDevices()` 只回 1+1 個空白的預設裝置、`selectAudioOutput` 不存在）。只能靠 `devicechange` 事件偵測「有變動」再由使用者一鍵確認（耳機／喇叭／未指定）後分開記住；使用者沒點時仍共用同一份設定。`devicechange` 只代表某個裝置加入或移除（可能是麥克風、相機、藍芽 HFP/HFP 切換），不代表預設輸出真的換了。我們不呼叫 `setSinkId` 指定裝置（讓聲音跟著系統預設），所以也無從由 sinkId 反推。
- WebAudio 的 highshelf 沒有 Q 參數，K 加權與 BS.1770 有約 ±0.3～0.5 dB 差異；擴充功能與測試頁用同一套節點鏈，彼此一致。
- 場景判斷的分數與門檻是經驗值，可能需要依實際影片調整。

## 開發與除錯
- 沒有建置流程：直接改檔，到 `chrome://extensions` 按「重新載入」，再重新整理分頁。
- 內容腳本日誌：DevTools Console 過濾 `[AutoLoudness]`（`hooked`、`scene →`、`locked`、`guard`、`learned`、`skip`）。
  其中 `網站重複接管同一個媒體元素 → 使用靜音替代節點` 來自 `mainworld.js`（MAIN world，頁面 Console 可見）：出現它是**正常**的，代表「本擴充先接管、網站（例如 B站 的響度正規化）拿到靜音替代節點」，沒有它反而可能代表順序反過來。
- 修改 `content.js` 後務必跑 `node --check content.js`；它是單一 IIFE，新增功能請沿用現有的區段註解（`/* ── … ── */`）。程式碼規範與 Review 檢查清單見 `docs/code-style-and-review-checklist.md`（改程式／審查前先看）。
- 查「擴充功能到底有沒有作用」：Console 過濾 `[AutoLoudness]`（`hooked` / `locked` / `ctx →` / `heal:`），或直接打 `__ALD()`。
- **跨世界診斷橋**（自動化工具看不到隔離世界的 console 時用）：網址加上 `#ald-debug` 後，在頁面 main world 執行 `window.postMessage({type:'ald-status-probe'},'*')`，content script 會回傳 `{type:'ald-status', ...diagSnapshot()}`（含 `v0dB`、`volume`、`contentLufs`、`estLufs`、`targetLufs`、`outputLufs`、`guardOff`、`stallMs` 等）。沒有 `#ald-debug` 時完全不回應，一般使用者不受影響。
- 改完檔案一定要在 `chrome://extensions` 按「重新載入」，否則 Chrome 還是跑舊碼。
- **改動純邏輯要同時改 `core.js` 並跑測試**：`node tests/core.test.js`（Node 內建 assert、零外部依賴；`core.js` 同時被內容腳本與 service worker 使用）。
- 檔案路徑含中文（`D:\下載\auto-loudness`），在 PowerShell 操作時注意編碼；寫入檔案用 UTF-8。
- 改動儲存格式時要考慮遷移（見 `model.v`）。
- 修過的 bug 與根因寫在 `docs/`（例：`docs/2026-12-16-bilibili-switch-bugfix-mainworld.md`＝3.1.1 B站 換片卡死；該資料夾的舊報告有更正註記，先看新的）。

## 可能的下一步
- 已評估但**刻意不做**（需先放寬產品原則或收益太小，使用者 2026-12-17 決定只做 P0）：
  - `bias` 上限由 +8 放寬到 +12：只在安靜片頭型站台有幫助，且會改學習行為，先觀察。
  - 即時護欄窗 10 → 8/6 區塊：只快 0.2–0.3 秒，收益太小。
- 在 YouTube 實測並依結果調整場景規則與頁面選擇器。
- 把 `Engine` 的音訊迴圈（量測→增益）也抽成可測試的部分，用假訊號驗證「鎖定後不漂移」。
- 引導頁與設定頁在 `settings` 改變時即時更新（目前靠 `visibilitychange`）。
- 測試音可考慮加入更像真人語音的素材。
- 輸出裝置：實測 `devicechange` 在 Windows 實機插拔耳機時 Chrome 158 是否每次都觸發（未實測，需真人硬體）；若未來 Chrome 開放無權限的預設輸出資訊或 `selectAudioOutput()`，可改成裝置一變就自動判定類型；多裝置（例如同時接耳機＋麥克風）時事件可能連續觸發，已用 30 秒節流。音量測試頁目前沒有「切換要測哪個裝置」的按鈕，靠彈窗事先選。
- 音量測試頁的「儲存」會把 `settings.target`（default 時）或 `settings.device.targets[dev]` 寫入手動目標；`options.js` 2026-12-17 起也讀寫**目前選定裝置**的目標（未指定＝共用 `settings.target`），兩邊一致。切換裝置時選項頁的欄位不會跟著重載（重新整理即可看到該裝置的目標）。
