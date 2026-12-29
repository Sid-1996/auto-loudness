# Auto Loudness — 程式碼規範與 Code Review 檢查清單

> 適用對象：所有修改本擴充功能的人類開發者與 AI agent。
> 上位文件：`AGENTS.md`（**產品原則與已知限制優先於本規範**；兩者衝突時以 `AGENTS.md` 為準）。
> 標記：**MUST**＝強制、**SHOULD**＝建議、**MUST NOT**＝禁止。

---

## 一、程式碼規範

### 1. 通用慣例

| 項目 | 規範 |
|---|---|
| 編碼與格式 | UTF-8；縮排 **2 空格**；字串用**單引號**；語句**加分號**；可用性視野內 `const` 優先、`let` 次之，**MUST NOT** 用 `var` |
| 嚴格模式 | 每個 IIFE／模組開頭 `'use strict';`（`core.js` 的 factory、`content.js`、`ui.js`、`tests/core.test.js`） |
| 語言 | 介面文字、註解、錯誤／狀態說明一律**繁體中文**；變數與函式名稱用英文 |
| 依賴 | **MUST NOT** 新增外部套件、CDN、建置步驟或打包工具；只用瀏覽器／Node 內建 API |
| 網路 | **MUST NOT** 新增對外連線；既有例外僅「GitHub Releases 版本檢查」與「使用者明確開啟的 LLM」 |
| 檔案標頭 | JS 檔首行註解說明版本與職責，例如 `// Auto Loudness v3.1 — content script（每個 frame 各跑一份）`；`ui.css`／`ui.js` 用 `/* ===...=== */` 區塊 |
| 區段註解 | 頂層 `/* ───────────── 標題 ───────────── */`；方法／區域內 `/* ── 標題 ── */`。`content.js` 新增功能**MUST** 沿用此格式 |
| 註解內容 | 解釋**為什麼**（實測限制、踩過的坑、取捨），不只是重述程式碼；門檻／時間常數旁標註單位與由來 |
| 常數 | 門檻、時間常數、上限、臨界值 **MUST** 提為 `UPPER_SNAKE_CASE` 常數並寫單位（dB／ms／s／區塊），**MUST NOT** 在邏輯中散落魔術數字 |
| 命名 | 函式／變數 `camelCase`；常數 `UPPER_SNAKE_CASE`；`Core`（`globalThis.ALCore`）首字母大寫；CSS class 用 `component`、`component--tone` 形式 |
| 日誌 | 一律 `console.debug('[AutoLoudness]', ...)`（content.js 可用 `log()` 包裝）；可能擲例的日誌（如 `mainworld.js`）用 `try/catch` 包住，**MUST NOT** 讓日誌中斷程式 |
| 容錯 | 對網站 DOM、Chrome API、音訊節點操作採「失敗不崩潰」：非關鍵路徑 `try { ... } catch {}`，關鍵路徑記錄 `skipReason` 或 `diag` |

### 2. 分層與職責邊界

| 檔案 | 可放 | 不可放 |
|---|---|---|
| `core.js` | 純邏輯：響度、學習權重、目標響度、場景評分與防抖動、漸變數學、版本比較、裝置資料視圖、網址鍵 | **MUST NOT** 使用 `window`／`document`／`chrome`／`AudioContext`／`fetch`；**MUST NOT** 直接讀寫全域狀態。必須能同時被 `globalThis.ALCore` 與 `require('../core.js')` 使用 |
| `content.js` | 每個 frame 一份的執行層：DOM 擷取、WebAudio 圖、`chrome.storage`、事件與計時器、訊息回應 | **MUST NOT** 重複實作已存在於 `core.js` 的演算法；純邏輯一律解構 `Core` 使用 |
| `mainworld.js` | 最小相容補丁：僅在 `createMediaElementSource` 原本會擲 `InvalidStateError` 時回傳靜音替代 `GainNode` | **MUST NOT** 吞掉其他錯誤；**MUST** 維持 `__alMainPatched`／`__alPatched` 冪等旗標 |
| `background.js` | service worker：LLM 分類、安裝引導、徽章、自動播放探測、版本更新提醒 | **MUST NOT** 假設記憶體常駐；`chrome.alarms.create` 前 **MUST** 先 `get` 避免重設週期；非同步 `onMessage` **MUST** `return true` |
| `popup.js` / `options.js` / `welcome.js` / `calibrate.js` / `ui.js` / `ui.css` | 四頁共用設計系統與互動 | **MUST NOT** 引入未授權的 `innerHTML` 字串拼接；無 `chrome.*` 時 **SHOULD** 安全降級（預覽模式） |

> **新增純邏輯的硬性流程**：改 `core.js` → 在 `tests/core.test.js` 補對應測試 → 跑 `node tests/core.test.js`。沒有測試的純邏輯不予通過 Review。

### 3. 音訊處理與狀態機（本專案最高風險區）

1. **接管不可逆**：`createMediaElementSource()` 無法撤銷。接管前 **MUST** 同時滿足 `ctx.state === 'running'`（`ensureCtxRunning()`）、`canHook(el)`（同源／blob／有 `crossorigin`、無 `mediaKeys`）、網站未停用。**MUST NOT** 以「使用者有互動過」取代 `ctx.state === 'running'`。
2. **訊號鏈**：`media element → MediaElementSource → GainNode(AGC) → WaveShaper(軟限幅) → destination`；量測分支獨立前饋，不影響輸出。**MUST NOT** 使用 `DynamicsCompressorNode`（自動補償增益會破壞校準）或 `AudioWorklet`（CSP 會擋）。
3. **增益漸變**：所有增益變化 **MUST** 經 `rampTo()`（`setTargetAtTime`）；降增益快、升增益慢。唯一例外是 `START_DB = -9` 的初始與換片 `reset()` 直接到位。
4. **三種響度估計不可混用**：校準用 `medianLufs`（抗片頭爆音）、護欄用 `gatedLufs`（BS.1770 門檻）、30 秒一次性偏小聲修正用 `histMedianLufs`。
5. **校準上限**：`CAL_BOOST_MAX` 只限制「內容增益」（`calGain()`），網站小音量補償 `−vTerm` 全額保留；**MUST NOT** 把兩者相加後一起裁切。`CAL_BLOCKS = 30` **刻意不縮短**（抗 1 秒大聲片頭）。
6. **鎖定語意**：`phase === 'locked'` 後增益不隨音量起伏漂移；場景切換只更新 `this.scene` 與 `shaper.curve`，**MUST NOT** 改 `this.O`、不 `rampTo`。`retarget()` 是唯一讓已鎖定影片平順移動的入口。
7. **護欄判斷**：超出量看實際輸出且**不可加 `bias`**（會與 `estC = calC + bias` 互相抵銷）；下壓量用**目標增益 `gT`** 計算，不是漸變中的 `g`。`gOff` 只降不升，回補上限 `0`。
8. **換片重置**：`reset()` **MUST** 先 `finalize()` 舊片，再將增益立即設回 `START_DB`，並歸零所有每支影片狀態（`corrected`、`v0/vC`、`healCheck` 的 `lastCt / stallSince / sawCtxDown / reloadTried / healStage`、`blocks`）。
9. **自癒分級**：停滯 ≥3 秒只 `el.play()`；再 6 秒仍不動且 `readyState === 0` 才 `el.load()`（每片一次）。**MUST NOT** 在 `readyState > 0` 時呼叫 `el.load()` 打掉網站播放器狀態。
10. **直播**：`duration === Infinity` 時 **`afterLock()` 不記基準、`finalize()` 不學偏移／不寫影片記憶、不做 30 秒修正**；使用者的 `nudge`／音量鍵仍照常學習。

### 4. 儲存、相容性與並發

- 所有 `settings`／`model`／`status`／`nudge` 欄位新增一律 **additive**：既有欄位名稱與語意不變；`status` 的 `skip` 僅 `occupied`／`gesture`／`unsupported`／`paused`／`nomedia`。
- 修改儲存結構 **MUST** 考量新舊資料相容與遷移（見 `model.v`）。
- 多分頁／多 frame 寫 `model` **MUST** 走 `updateModel()`（讀最新 → 改 → `pruneModel` → 寫回）；`pruneModel` 必須同時清理 `model.dev` 內各裝置設定檔。
- 輸出裝置相關：`bias`／`vm` 共用，目標與學習偏移依 `default`／`speaker`／`headphone` 分開；不要求麥克風權限、不讀裝置名稱、不呼叫 `setSinkId`。
- 訊息型別與拼字以 `AGENTS.md` 為準（注意 `dismissSetup`，非 `dismissDetup`）；`tabs.sendMessage` 只取最先回應的 frame，多 frame 的優先序延遲（正在播 0ms → `skipReason` 60ms → `paused` 140ms → `nomedia` 260ms）**MUST NOT** 改變。

### 5. UI 與 CSS

- 顏色、圓角、間距、字階、狀態色 **MUST** 使用 `ui.css` 的 CSS variable token；**MUST NOT** 硬編碼主題相關色值，深色／淺色皆須可讀。
- 狀態色語意固定：`--hot` 太大聲、`--cold` 太小聲、`--ok` 正常、`--warn` 注意、`--idle` 未量測／停用。
- 數字顯示 **SHOULD** 走 `ui.js` 的 `fmt`／`signed`／`pct`，明確標示 dB／LUFS 單位；使用繁體中文與完整句子，避免只有代號。
- 透明度是產品原則：目標分解、學習進度、未生效原因（`skip`）與場景判斷依據 **MUST** 在彈窗可見。

### 6. 測試與提交前驗證

MUST 全部通過才算完成：

```bash
node --check core.js && node --check content.js && node --check background.js && node --check mainworld.js
node tests/core.test.js
node tests/sound-check.js        # 僅改動 calibrate.js 測試音時需要
```

- 純邏輯變更 **MUST** 補 `tests/core.test.js`（`node:assert/strict`，含邊界與回歸案例）。
- 未封裝擴充功能會快取程式碼：改完 **MUST** 到 `chrome://extensions` 按「重新載入」＋重新整理分頁，再於 B站 實測播放／校準／同分頁換片。
- 修過的 bug 與根因 **SHOULD** 寫入 `docs/`；新報告優先於改寫舊報告（舊報告可能有更正註記）。

---

## 二、Code Review 檢查清單

Reviewer 順序：先讀 `AGENTS.md` 的「產品原則」與「已知限制」→ 看 diff → 跑驗證指令 → 依 A～G 逐條勾選 → 實機驗證 → 給結論。

### A. 產品原則（違反即 Block）

- [ ] **A1** 開頭約 3 秒校準後即鎖定；播放中沒有新增持續調整增益的邏輯（僅護欄與每片最多一次、約 30 秒、≥6 dB 且偏小聲的 τ=5s 修正）。
- [ ] **A2** 目標響度由使用者掌控：手動目標優先於自動推算；音量測試頁寫入目前選定裝置的目標。
- [ ] **A3** 需要權限／設定時有主動引導（引導頁、徽章、頁內提醒、一鍵腳本）；未生效時有明確 `skip` 說明。
- [ ] **A4** 學習透明：彈窗看得到基準、偏移、觀察進度、場景依據；學習開關生效。
- [ ] **A5** 介面與註解為繁體中文；零外部依賴、無建置步驟；無未授權對外連線；學習資料只存本機。

### B. 分層與純邏輯

- [ ] **B1** 新增／修改的純邏輯放在 `core.js`，且**不含任何瀏覽器 API**；`content.js` 只解構複用，不另寫一份。
- [ ] **B2** `core.js` 的 UMD-lite 導出（Node `module.exports`／瀏覽器 `globalThis.ALCore`）未被破壞。
- [ ] **B3** `tests/core.test.js` 已補齊正面、邊界（空陣列／null／門檻／限幅）與回歸案例，且全部通過。
- [ ] **B4** `mainworld.js` 只攔截 `InvalidStateError`，其他錯誤原樣拋出；冪等旗標仍在。
- [ ] **B5** `background.js` 的 alarm 建立先 `get` 再 `create`；所有非同步訊息處理回傳 `true`。

### C. 音訊安全與狀態機（高風險）

- [ ] **C1** 接管前確認 `ctx.state === 'running'` 且 `canHook(el)`（含 `mediaKeys`／跨來源 CORS 檢查）；沒有任何路徑會在 suspended context 下接管。
- [ ] **C2** 所有增益變更加過 `rampTo()`；除了 `START_DB` 初始／`reset()`，沒有直接 `setValueAtTime` 跳變。
- [ ] **C3** 校準／護欄／30 秒修正分別用 `medianLufs`／`gatedLufs`／`histMedianLufs`；`CAL_BOOST_MAX` 只裁內容增益、不裁 `−vTerm`。
- [ ] **C4** 鎖定後 `setScene` 不改 `this.O`、不 `rampTo`；`lockScene` 用於 `gainTargetFor` 與護欄判斷。
- [ ] **C5** 護欄判斷式**沒有加 `bias`**；下壓量用 `gT` 而非 `g`；`gOff ≤ 0` 且回補有空閒／drift／速率限制。
- [ ] **C6** `v0` 只在第一次真的有聲音時建立；1.5 秒內無使用者操作卻音量變化時走「網站自己改音量」重定基準，不學習。
- [ ] **C7** `reset()` 先 `finalize()`，立即回到 `START_DB`，並清空 `blocks` 與所有自癒／修正／每片狀態。
- [ ] **C8** 自癒分兩級；`el.load()` 只在不曾載入（`readyState === 0`）時執行且每片一次。
- [ ] **C9** 直播（`duration === Infinity`）不記基準、不學 `bias`／`vm`、不做 30 秒修正；`durationchange` 與 `reset()` 有重判／歸零。
- [ ] **C10** 未使用 `DynamicsCompressorNode` 或 `AudioWorklet`；量測分支與輸出分支分離。

### D. 儲存、相容性與並發

- [ ] **D1** `settings`／`model`／`status`／`nudge` 的欄位變動皆為 additive，既有欄位語意不變；`skip` 值仍為五種約定值。
- [ ] **D2** 儲存結構變動有遷移策略（舊 `model.v` 資料可安全升級；`frozen=true, v=null` 等舊資料不會卡死）。
- [ ] **D3** 寫 `model` 走 `updateModel()` 讀最新再改；`pruneModel` 同時清理 `model.dev` 各裝置的上限。
- [ ] **D4** 輸出裝置：目標與學習資料隔離；`bias`／`vm` 共用；`devicechange` 只在播放中提示且有 30 秒節流；未要求麥克風權限。
- [ ] **D5** 看門狗與警示 toast 只在使用者按下時才 `location.reload()`，絕不自動重載；同一網址／每分鐘頻率限制仍在。
- [ ] **D6** 版本更新只提醒不下載、不自動更新；`manifest.json` 沒有 `update_url`；`update.skipped` 生效。

### E. 訊息協定與多 frame

- [ ] **E1** 所有訊息型別與 `AGENTS.md` 一致（無拼字漂移）；popup／content／background 三端欄位對齊。
- [ ] **E2** `status` 多 frame 回應優先序延遲未被更動；只有正在播的 frame 回 `nudge`。
- [ ] **E3** `nudge {db}` 回傳 `{ ok, gain, gainTarget, norm, outputLufs, ramping, target, scene }`，數值語意與 `status` 一致。
- [ ] **E4** 跨世界診斷橋仍受 `#ald-debug` 保護；`__ALD()`／`diagSnapshot()` 未提供給一般網站讀取內部狀態的通道。

### F. UI、隱私與可用性

- [ ] **F1** 新樣式只用 `ui.css` token，深色／淺色皆通過檢查；沒有硬編碼的主題色。
- [ ] **F2** 介面文字繁體中文、無簡繁混用；數字有單位且使用 `ui.js` 格式化工具。
- [ ] **F3** 「為什麼是這個音量？」、未生效原因、護欄／場景／學習狀態在彈窗可見且數值不與 `status` 矛盾。
- [ ] **F4** 無 `chrome.*` 開啟頁面時不擲未捕獲例外；LLM 只送 host／title／channel，不送音訊或個人資料。

### G. 驗證與文件

- [ ] **G1** `node --check` 通過於所有改動的 JS 檔。
- [ ] **G2** `node tests/core.test.js` 全數 `[OK]`（若有 `FAIL`，不予通過）。
- [ ] **G3** 在 `chrome://extensions` 重新載入並重新整理分頁後，於 B站 實測播放／校準／同分頁換片；Console 無未預期例外。
- [ ] **G4** 涉及音訊圖或換片的改動，已確認「網站重複接管」日誌與 `__ALD()` 狀態符合預期。
- [ ] **G5** 若修正 bug，根因與修正說明已記錄於 `docs/`；若改動儲存或訊息協定，`AGENTS.md` 已同步更新。

---

## 三、Review 結論與退回準則

| 結論 | 條件 |
|---|---|
| **Approve** | A～G 全數符合，實測通過 |
| **Approve with nits** | 僅有樣式／命名／註解等不影響行為的建議，且 Reviewer 認可可後續處理 |
| **Request changes** | B～G 有遺漏或測試不足，但不涉及產品原則與音訊安全 |
| **Block** | **A 任一項不符**、**C 任一項不符**，或命中下方紅線 |

### 命中即退回的紅線（取自本專案真實事故）

1. 在 `ctx.state !== 'running'` 時接管媒體元素 → 影片永遠不前進、播放器卡死。
2. 讓網站自己的 `createMediaElementSource` 擲出未處理的 `InvalidStateError` → B站 換片後黑畫面、整頁像死掉。
3. 護欄判斷式加上 `bias`，或下壓量用 `g` 而非 `gT` → 突發大聲完全不觸發或正常內容誤觸。
4. 把 `CAL_BOOST_MAX` 套在總增益上 → 低網站音量時的補償被吃掉。
5. 縮短 `CAL_BLOCKS` 或改用平均值校準 → 1 秒大聲片頭主導鎖定，整片偏小聲十餘 dB。
6. 在 `readyState > 0` 時呼叫 `el.load()` 或讓自癒狀態跨片殘留 → 打掉網站播放器狀態、下一支無法自癒。
7. 破壞 `tabs.sendMessage` 的多 frame 延遲優先序 → 彈窗在「已鎖定」與「沒有影音」之間亂跳。
8. 讓 `model.base[host]` 出現 `frozen=true, v=null` 且無修復路徑 → 學習資料永久卡死。
9. `chrome.alarms.create` 未先檢查既有 alarm → 每次 service worker 啟動重設 12 小時週期，永遠等不到。
10. 新增 `update_url`、自動下載或自動覆寫檔案 → 違反使用者明確要求。

### 結論回報模板

```text
結論：Approve / Approve with nits / Request changes / Block
檢查範圍：<檔案列表>
已通過：node --check、node tests/core.test.js、B站實測（…）
問題：
  - [Block|Request changes|Nit] <檔案:行號>：<問題> → <具體修法>
備註：<取捨、未實測項目、需真人硬體驗證的項目>
```
