# B站「同一分頁換片失效」— 根因與修復報告

> **⚠ 2026-12-16 更正（3.1.1）**：本文件把根因歸給「context 沒 running 就接管」是**錯的**。
> 同分頁換片卡死的真正主因是 **B站 播放器自己的響度正規化（`audioEffect`）與本擴充搶同一個 `<video>` 的 `createMediaElementSource`**，
> 擲出 `InvalidStateError` 之後 B站 播放器的銷毀流程中斷。
> 請看 **`docs/2026-12-16-bilibili-switch-bugfix-mainworld.md`**。
> 本文件其餘內容仍然成立：context 沒 running 就接管會讓元素死亡是真的、`el.load()` 自癒與 `__ALD()` 診斷都該保留。

- 日期：2026-12-16
- 對象版本：3.1.0（本次只動 `content.js`，另更新 `AGENTS.md`）
- 環境：作者真實 Chrome 158.0.8127.108（擴充功能以未封裝方式載入 `D:\下載\auto-loudness`，extension id `ihdagdkgmepgbmnaiopmdlefkldgigaa`）＋ 隔離設定檔的真實 Chrome 158（CDP `Extensions.loadUnpacked` 載入同一份程式碼）

## 一、現象歸因（四種現象分開驗證）

| 現象 | 判定 | 證據 |
|---|---|---|
| ① 點另一支影片後頁面根本沒有跳轉 | **部分**：網址有跳轉（`/video/BV1Dv411b7Ee/`），但畫面與標題停在舊片，看起來像沒跳轉 | 作者 Chrome 實測：`location.href` 已換成新 BV，`h1` 仍是舊標題 |
| ② 有畫面但影片不播放 | **是（根徵）**：播放器卡在「載不進來」 | 換片後同一個 `<video>`（元素標記 `MARK6gkdza:0` 仍在）變成 `readyState=0 / networkState=0~2 / duration=0 / paused=true`，新來源永遠不進來 |
| ③ 聲音不對 | **無法直接量測**（本機無法讀輸出裝置），但成因指向同一個機制 | 元素被 WebAudio context 綁死，context 一停就沒有聲音、也無法前進 |
| ④ 只有同一分頁換片才出問題 | **是** | 重新開分頁／重新整理後第一支影片正常播（實測 ct 走到 158 秒）；只有「同一分頁換第二支」會死 |

額外量到：卡住的分頁主執行緒被塞住（3.6 秒只有 4 個 rAF、50ms 忙迴圈實際跑 222ms）；同一個 Chrome 的新分頁卻是 361 影格／50ms → 是「那個分頁壞掉」，不是 Chrome 整體慢。

## 二、根因

**不是** SPA 路由、**不是**例外、**不是**場景判斷或 rampTo。真正的機制是瀏覽器層級的：

1. `createMediaElementSource(el)` 不可逆。元素一旦接上 WebAudio，聲音與播放就由那個 AudioContext 決定。
2. **context 沒在 running 就接管 → 元素永久死亡**（實測 Chrome 158，純頁面實驗可重現）：
   - 影片永遠不會前進（`currentTime` 停在 0、paused 永遠 true），
   - 之後網站換 `src` 也永遠載不進來（`readyState` 停在 0），播放器整個卡死。
3. **context 被暫停後，元素不會自己復活**：實測 `ctx.suspend()` → 網站換 src → `ctx.resume()`，元素仍停在 `ct=0`；有效的補救是 `resume` 之外再 `el.load()`。
4. 舊版 `content.js` 的 `audioReady()` 只看「使用者有互動過」就放行：
   `if (!navigator.userActivation || navigator.userActivation.hasBeenActive) return true;`
   → 完全不確認 context 是否 running，而且 `resume()` 是在 `new Engine(el)`（**已不可逆接管**）之後才呼叫。
5. B站 SPA 換片會**重用同一個 `<video>` 元素**，所以第一次接管不良就等於該分頁之後每一支影片都死掉 → 正是「同分頁都無法再開啟或撥放其他影片」。
6. 舊版還有兩個放大器：啟動嘗試結果被永久快取（失敗一次就不再重試）、`resume()` 只在 statechange 回呼裡呼叫一次（Chrome 常會拒絕，之後就再也拉不回來）。

舊碼行號（修復前的 `content.js`）：`audioReady()` 在第 749 行附近、接管在 `maybeHook()` 的 `new Engine(el)`、watchdog／自癒／診斷皆不存在。

## 三、修復（只動 `content.js`，最小範圍）

| 位置 | 內容 |
|---|---|
| `content.js:197-233` | `getCtx()` 加上 `ctx.onstatechange` 看住狀態；新增 `ensureCtxRunning()`：真的把 context 拉成 `running` 才回傳 true；啟動嘗試不永久快取 |
| `content.js:748-752` | `audioReady()` 改為只認 `ctx.state === 'running'`，「使用者有互動過」不再當放行條件 |
| `content.js:797-806` | `gestureHandler()` 改成在手勢裡等 context 真的跑起來再接管 |
| `content.js:857` | 全域迴圈持續重試 `resumeCtx()`（Chrome 常會拒絕 statechange 裡的第一次 resume） |
| `content.js:580-604` | 新增 `Engine.healCheck()`：偵測元素不再前進＋確認 context 中途被暫停 → `el.load()` 讓網站原本那次的載入重跑，必要時續播 |
| `content.js:296-303 / 321-322 / 534-536` | Engine 增加 `playedOnce / wasPlaying / lastCt / stallSince / sawCtxDown / reloadTried` 與 `loadstart`／`playing` 監聽 |
| `content.js:866-872` | 全域迴圈對「所有」引擎做自癒檢查（影片一停，引擎會被移出 `active`，但卡住的元素還在） |
| `content.js:1004-1008` | `status` 訊息新增 additive 欄位 `diag`（ctx 狀態／引擎數／是否卡住） |
| `content.js:1016-1030` | 新增診斷 `globalThis.__ALD()`：Console 一行就能看到 context 狀態與每個媒體元素的階段／增益／是否卡住 |

**沒有關掉任何核心功能**：仍然接管、仍然開頭校準後鎖定、仍然播放中不隨音量起伏調整、目標響度仍由使用者掌控、仍然會學。改的是「什麼時候才接管」與「接管後 context 被暫停時怎麼自癒」。

## 四、驗證證據

### 4.1 靜態與單元測試
- `node --check`：content.js / core.js / background.js / popup.js / welcome.js / calibrate.js / options.js / ui.js / tests/core.test.js 全部 exit 0。
- `node tests/core.test.js` → **46 項通過，0 項失敗**（core.js 未改動）。

### 4.2 真實 Chrome 的 A/B（同一支腳本、同一個 Chrome、同一個 B站頁面）
- **EXT=0（不載入擴充功能）**：點推薦影片 → 網址換、`h1` 換、`src` 換、影片持續播放 → **完全正常**。
- **EXT=1（載入擴充功能）** → 症狀出現。
- 結論：擴充功能是唯一原因；不是 B站、不是網路、不是 Chrome。

### 4.3 修好後（真實 B站＋修好的 content.js）
- 有 autoplay 旗標：`hooked` → `locked content -15.6 LUFS` → 點第二支：**同一個元素換源成功、h1 更新、持續播放（ct 15.2）**，並對新片重新校準鎖定（`locked content -13.2 LUFS`）→ 產品原則維持（換片後重新開頭校準、之後鎖定）。
- 沒有 autoplay 旗標（一般使用者的 Chrome）：擴充功能**不接管**（AL 日誌為空），影片照常播放、換片照常成功 → **F1 的效果：沒有 running 的 context 就不碰網站的元素**。

### 4.4 機制實驗（純頁面，隔離出瀏覽器行為）
| 實驗 | 結果 |
|---|---|
| 無手勢建 ctx（suspended）→ 掛 MediaElementSource | 影片永遠 ct=0；換 src 後 rs 停在 0 → **重現作者症狀** |
| attach（running）→ `ctx.suspend()` → 換 src → `ctx.resume()` | 元素**不會**復活 → 需要自癒 |
| 同上 + `el.load()` | 元素復活並繼續播新片 → **自癒手段有效** |
| 修好後：強制 suspend → 網站換 src | context 1.5 秒內回到 running、換源後繼續播放、重新鎖定 → **主要防線有效** |

### 4.5 版本判定（重要）
實測：**Chrome 對未封裝擴充功能會快取程式碼**——擴充功能載入後再改磁碟，重新導頁也不會吃到新碼。作者的 Chrome 是 **2026-12-15 14:39** 啟動的（工作列捷徑），所以它跑的是**昨天磁碟上的版本**，不是今天 03:48–04:12 寫入的 3.1.0。
因此：作者回報的症狀**不屬於本次 3.1.0 升級的回歸**，而是「擴充功能早就有的既有缺陷」被作者在 B站撞到；3.1.0 的新功能（SPA 監看、rampTo、場景切換）已被逐一排除（見 notes.md H2/H4）。
**要讓作者測到本次修復，必須在 `chrome://extensions` 按一次「重新載入」**（未封裝擴充功能的必做步驟）。

## 五、作者親手驗的步驟

1. 開 `chrome://extensions` → 找到 **Auto Loudness** → 看版本號（按「重新載入」後應顯示 3.1.0）→ 按 **重新載入**（或直接重開 Chrome）。
2. 開一支 B站影片（例：`https://www.bilibili.com/video/BV1HQUTzhE4C/`），確認**聲音有被處理**（Console 應出現 `[AutoLoudness] hooked` 與 `locked`）。
3. **在同一分頁**點右側推薦的另一支影片 → 應該：網址換、標題換、影片換並開始播放（這是本次修的目標）。
4. 若仍然卡住：在該分頁按 F12 → Console 打 `__ALD()` → 把輸出貼回（重點看 `ctx` 是不是 `running`、有沒有 `sawCtxDown: true` 或 `reloadTried: true`）。
5. Console 過濾 `[AutoLoudness]`：若出現 `ctx → suspended` 代表 Chrome 暫停過 context（看 `heal:` 有沒有出現＝有沒有自癒成功）。
6. 順手確認其他功能沒壞：音量測試頁調一個舒服的音量、彈窗的「這支太大聲／太小聲」、場景切換提示。

## 六、殘餘風險

1. **接管仍不可逆**：修法是降低機率＋自癒，不是能隨時取消接管。若 Chrome 長期拒絕 `resume()`（例如分頁一直是背景），元素仍可能卡住——`heal:` 會嘗試補救，但成效取決於 Chrome 肯不肯讓 context 跑起來（合成環境中 resume() 會一直 pending，真實環境未驗證）。
2. **Chrome 快取**：未封裝擴充功能改完一定要按「重新載入」，否則作者測到的還是舊碼（本次就是這樣才讓作者一直看到舊行為）。
3. **autoplay 旗標**：作者的「開始功能表」那個捷徑沒加參數（只有工作列那個有）。沒有旗標時擴充功能會等第一次互動才接管——這是設計如此，但第一次互動前影片不會被處理。
4. **自癒會動到網站的元素**（`el.load()`）：只在「context 中途被暫停過 ＋ 元素確實不再前進 ＋ 停滯 ≥3 秒」三條件同時成立時才動作，且每個元素只試一次，避免和網站搶。
5. 聲音「不對」這一項無法在本機量測（瀏覽器不開放輸出裝置資訊），作者需靠耳朵確認。
6. 作者當下那個分頁的 context 是被哪一條規則暫停（背景分頁／音訊不可聽／並行 context 上限）尚未確定，需要第 5 步的 `__ALD()` 輸出才能收斂。
