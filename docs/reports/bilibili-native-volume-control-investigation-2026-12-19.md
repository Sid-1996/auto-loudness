# B站原生音量滑桿失效問題 — 真機調查報告

- 日期：2026-12-19
- 版本：`manifest.json` 3.4.0（工作目錄 `D:\下載\auto-loudness`，`git status` 乾淨，HEAD `e2b7a7d`）
- 性質：**唯讀調查**。沒有修改任何專案程式碼、manifest、設定或學習資料，也沒有 commit / push。
- 操作方式：以 `browse` 擴充功能操作使用者真實的 Chrome（CDP），在真實 B站 影片頁上操作播放器原生音量滑桿。

---

## A. 執行環境

| 項目 | 值 |
|---|---|
| Chrome 版本 | **159.0.0.0**（`navigator.userAgent`：`Chrome/159.0.0.0`，Windows 11 x64） |
| Auto Loudness 實際載入版本 | **無法取得**。`browse` 無法開啟 `chrome://`（擴充功能管理頁）或 `chrome-extension://` 頁面，因此無法直接讀取瀏覽器實際載入的版本 |
| 已知的程式碼狀態 | 專案目錄 `manifest.json` = 3.4.0、git 工作區乾淨；載入瀏覽器的內容腳本行為與現行程式碼一致（`status` 含 `device`、`diag.watchdog` 等欄位） |
| 是否確認已重新載入最新程式碼 | **未確認**（無法從瀏覽器外部驗證；建議使用者到 `chrome://extensions` 按「重新載入」後再測） |
| 測試頁面 | `https://www.bilibili.com/video/BV1XFCUzUE77`（調查開始時另有一次自動換片到 `BV1SDkoYWEt2`） |
| 測試影片 | BV1XFCUzUE77，長度 217.9 秒；播放器為新版 bpx 播放器；頁面上**只有一個** `<video>`，`currentSrc` 為 `blob:https://www.bilibili.com/...` |
| 起始播放器狀態 | `volume 0.5`、`muted false`、`paused false`、`readyState 4`；Auto Loudness 已接管且 `phase = locked` |
| B站播放器音量正規化 | `bpx_player_profile.media.loudnessSwitch = 0`；`bilibili_player_kv_config.dash_config` 沒有 `loudness_enable` → 本次工作階段 B站自己的響度正規化**沒有啟動**（Console 也沒有 `mainworld.js` 的靜音替代節點訊息） |

> 補充：調查期間影片自然播畢後 B站自動換片兩次，播放都正常（沒有重現 2026-12-16 的換片卡死）。

---

## B. 實驗紀錄

### B-1. 原生滑桿對 `HTMLVideoElement` 的影響（真實點擊／拖曳）

操作位置：播放器右下角音量按鈕（`.bpx-player-ctrl-volume`）展開的垂直滑桿（`.bpx-player-ctrl-volume-progress .bui-track`），以真實滑鼠事件點擊／拖曳。頁面上唯一的 `<video>` 就是播放中的主影片。

| 測試階段 | B站滑桿位置 | video.volume | muted | Auto Loudness gain | gainTarget | outputLufs | 聽感 |
|---|---:|---:|---|---:|---:|---:|---|
| 初始（第一次載入） | 50 | 0.500 | false | -3.22 | -3.23 | -15.6 | 無法取得（自動化無法聽） |
| 點擊至 80% | 82 | 0.822 | false | -3.23 | -3.23 | -10.2 | 無法取得 |
| （換片後新影片）拖曳至 20% | 21 | 0.210 | false | 7.26 | 7.26 | -16.0 | 無法取得 |
| 重新載入頁面後 | 21 | 0.210 | false | 7.26 | 7.26 | -31.8 | 無法取得 |
| 點擊至 80%（立刻量） | 80 | 0.799 | false | 7.26 | 7.26 | -1.5 | 無法取得 |
| 約 1 秒後（學習結算） | 80 | 0.799 | false | 7.26 | 7.26 | -2.9 | 無法取得 |
| 拖曳至 20%（立刻量） | 20 | 0.199 | false | 7.26 | 7.26 | -16.0 | 無法取得 |
| 約 1 秒後（學習結算） | 20 | 0.199 | false | 7.26 | 7.26 | -15.8 | 無法取得 |
| 程式化 `player.setVolume(0.6)`（無手勢） | 60 | 0.600 | false | 7.26 | 7.26 | -2.9 | 無法取得 |
| 還原至 50% | 50 | 0.499 | false | -1.54 | -1.54 | -18.3 | 無法取得 |

同期 `__ALD()`（跨世界診斷橋，`#ald-debug`）觀察：

- `ctx`：`running`；`engines`：1 個引擎，`phase`：`locked`。
- 滑桿變動的**當下**：`gain`／`gainTarget` **完全不變**，只有 `volDb`（-13.6 → -1.9 → -14）與 `outputLufs` 跟著變；`v0dB` 在真實手勢操作下**不變**。
- 約 0.7 秒後：`targetLufs` 因隱式學習移動（例：-12 → -9.1 → -12.1），但**目前影片的 gain 不會被重新計算**（`retarget()` 只由設定變更或 nudge 觸發）。
- 程式化（無手勢）改音量：`v0dB` 會被重定為新音量（-13.6 → -4.4），這是「網站自己改音量」的設計路徑。

### B-2. 對照實驗：元素音量是否作用在 `MediaElementSource` 之前（與擴充功能無關）

在頁面上建立自己的測試音（440 Hz 正弦波、WAV blob）、先自行 `createMediaElementSource`（讓擴充功能跳過該元素）、接到 analyser，再以 0 增益接到 destination（全程靜音）。量測不同 `audio.volume` 下的 RMS：

| element.volume | 平均 RMS | 相對 1.0 的比例 |
|---:|---:|---:|
| 1.0 | 0.2590 | 1.000 |
| 0.5 | 0.1295 | 0.500 |
| 0.2 | 0.0518 | 0.200 |
| 0.1 | 0.0259 | 0.100 |

→ **元素音量是線性作用在 MediaElementSource 的輸入之前**（在這個 Chrome 版本成立），亦即網站音量鍵會直接改變進到本擴充音訊鏈的訊號。

（第一次量測曾出現非線性比例，原因是 2 秒測試音在取樣途中播完，不是音量曲線；延長測試音並加 loop 後得到上表的一致性結果。）

---

## C. 根因判斷

### 已證實

1. **B站原生滑桿確實修改 `HTMLVideoElement.volume`**：真實點擊／拖曳讓 `video.volume` 由 0.5 → 0.822 → 0.21 → 0.799 → 0.199，滑桿數字（50/82/21/80/20）與 `volume × 100` 一致；`muted` 全程 false。
2. **B站內部音量 API**：`window.player` 存在，`player.setVolume` / `getVolume` 存在；`player.volume` 是 `undefined`；`window.H5Player` 不存在。B站目前版本的 `core.c21a5527.js` 原始碼顯示：
   - `setVolume=function(n,r,i){var o=this.mediaStore.video; r&&o.muted&&this.setMuted(!1,!1,i), o.volume=clamp(n,0,1), this.setState({muted:o.muted,volume:...})}`
   - `onVolumeChange=function(){this.settingStore.setState({muted:this.video.muted,volume:this.video.volume}), ...}`
   → B站音量是**元素層級**，不是它自己的 gain node（它的 gain node 只用於響度正規化）。
3. **Auto Loudness 接管的元素就是播放中的元素**：`#ald-debug` 診斷顯示唯一引擎的 `src` 與播放中 `<video>` 的 `currentSrc` 是同一 `blob:` 來源，頁面只有一個 video，`rs 4`、`paused false`。
4. **滑桿操作前後 Auto Loudness 的數值**：`gain`／`gainTarget` 不變（鎖定後設計如此），`volume`／`volDb`／`outputLufs` 隨滑桿變化；`ctx` 保持 `running`。
5. **`mainworld.js` 的靜音替代節點不會讓 B站音量失效**：替代節點只用在「元素已被別人接走」時，回給 B站的是它自己響度正規化圖的 source；B站的音量控制走 `HTMLMediaElement.volume`，而元素音量在兩種音訊圖之前就套用了（B-2 實測）。此外本次工作階段 B站的 `loudnessSwitch = 0`，B站響度正規化根本沒有建立（Console 無 `mainworld.js` 訊息）。
6. **沒有觀察到 B站音量與 Auto Loudness 增益互相覆蓋或抵銷**：鎖定階段 gain 固定，滑桿 dB 直接反映在輸出；學習只改「未來」的目標（目前影片不 retarget）；護欄以 `v0` 計算，不會因滑桿變動而反向補償。
7. **無手勢的程式化音量變動會被視為「網站自己改」**：`v0dB` 由 -13.6 重定為 -4.4（不學習）。

### 已排除

- 「`mainworld.js` 的靜音替代節點隔離了 B站音量控制」→ 與原始碼及實測都不符（B站音量是元素層級）。
- 「Auto Loudness 在鎖定後用增益把滑桿變動抵銷」→ `gain`／`gainTarget` 實測不隨滑桿變動。
- 「真實滑桿操作會被誤判為網站自行改音量（`v0` 重定）」→ 點擊與拖曳時 `v0dB` 都不變。
- 「元素音量不影響本擴充音訊鏈」→ B-2 實測為線性作用。

### 尚未證實（無法在目前環境重現的候選）

- 使用者實際遇到的情境**未重現**：本次在 B站頁面、滑桿點擊與拖曳、鎖定狀態下，量測到的值都顯示滑桿會改變輸出（約 12 dB 的音量差完整反映在 `outputLufs`）。
- **校準／settle 窗口**（程式碼判讀，未實測）：影片開始或換片後約 2 秒內，`onVol` 會讓 `v0` 跟隨目前音量，而校準階段每個 tick 都重算增益 → 這段窗口內調整音量可能被完全補償。窗口只有約 2 秒。
- **元素處於 muted 或 volume 0**（程式碼判讀）：此時 `vol() = 0`，`onVol` 直接返回，滑桿視覺上會動但本來就不會有聲音。
- **多個媒體元素**（未觀察到）：若聲音來自廣告／預覽等其他元素，主播放器滑桿就不會影響它；本次頁面只有一個 video，無法驗證。
- **B站響度正規化啟用時的互動**（未測）：目前 `loudnessSwitch = 0`；要測試必須改動使用者的 B站播放器設定，本次不允許，因此沒有測。
- 擴充功能實際載入的版本是否就是 3.4.0（無法讀取）。

### 對「根因」的結論

**目前沒有可重現的根因。** 現有證據**不支持**「mainworld 補丁使 B站滑桿失效」這個假說；也沒有證據顯示 Auto Loudness 會抵銷滑桿。若使用者回報屬實，最可能是「滑桿沒有改到實際播放中的元素音量」或「在 settle 窗口內調整」等尚未重現的情境，而不是本擴充的音訊鏈把音量吃掉。

---

## D. 修復建議

**先不修改程式碼。** 目前沒有可重現的缺陷，任何修改都會冒著破壞 2026-12-16 換片修復的風險。若之後要處理，至少比較這兩種方案：

| 方案 | 內容 | 最小修改範圍 | 預期影響 / 風險 |
|---|---|---|---|
| 1. 讓 B站滑桿變化正確反映至實際輸出 | 目前機制上已是如此（元素音量在來源端）。若仍要「更直覺」，可在鎖定後把 `v0` 固定為第一次真正的音量並在顯示上區分「網站音量」與「自動增益」，不改行為 | `content.js` 的 `onVol`／`status` 顯示（可選） | 幾乎無風險，但不解決任何已證實的問題 |
| 2. 建立明確的音量同步機制 | 在 `onVol` 的重定基準路徑同步 `retarget()`，或在 `commitVol` 學習後同步 `retarget()`，讓「網站音量變化」與「目標響度」有一致的語意 | `content.js` `onVol`／`commitVol`／`retarget` | 會改變產品行為（目前「鎖定後不因音量調整而動」是原則）；也可能讓隱式學習立即回饋到當前影片，需重新評估 |
| 3.（建議）先補證據 | 在 B站響度正規化啟用的環境、不同頁面（直播／番劇／首頁預覽）與不同調整時機重測；請使用者提供發生問題當下的 `__ALD()` 與 `#ald-debug` 診斷 | 無程式碼修改 | 低風險，能把「尚未證實」變成可判斷的證據 |

若要真正改 `mainworld.js`，**只有在能重現「B站音量不是元素層級」的證據後**才考慮，且必須重跑換片情境。

---

## E. 回歸風險

- **2026-12-16 換片卡死修復**：本次調查中 B站同分頁自動換片兩次都正常（標題與新影片都接上、沒有黑屏）；`mainworld.js` 未被修改。任何改動 `mainworld.js` 的方案都必須重跑該情境（含手動點推薦影片）。
- **`mainworld.js` 靜音替代節點**：本次證據顯示不需要為音量問題調整它；調整它會直接威脅換片修復。
- **其他網站**：任何改動 `onVol`／`v0`／學習步長的方案都會影響所有網站的隱式學習（因為 `content.js` 是共用的）。
- **隱式學習誤判**：已證實「無手勢的程式化音量變動」會重定基準且不學習；另有一個未實測的邊界：從 volume 0／muted 拉起時 `vC` 不會在靜音期間更新，之後的第一次調整可能被學成一次較大的 dB 差。建議未來若改學習邏輯，一併處理。
- **本次調查對使用者資料的副作用（非刻意修改設定，屬擴充功能的正常學習行為）**：
  - 透過真實滑桿操作觸發了隱式學習，`targetLufs` 在調查中由約 -14.2 漂移到 -15.2；
  - B站的持久化音量曾被測試改動，最後已用真機滑桿還原到 **50%**（調查開始時的值）；
  - 測試影片最後已暫停。
  - 沒有手動修改或清除任何設定／學習資料。

---

## 附：六個調查問題的簡答

1. **滑桿是否修改 `HTMLVideoElement.volume`？** 是（實測 + B站原始碼）。
2. **是否另外呼叫播放器 API？** 是透過 `window.player.setVolume()`，但最終仍是設 `video.volume`；`player.volume` 不存在、`H5Player` 不存在。
3. **接管的元素是否就是播放中的元素？** 是（唯一 video、blob 來源一致、`rs 4`、播放中）。
4. **`gain`／`gainTarget`／`volume`／`outputLufs` 是否變化？** 滑桿當下 `gain`／`gainTarget` 不變；`volume`／`volDb`／`outputLufs` 變化。
5. **靜音替代節點是否讓 B站音量失效？** 否（它只影響 B站響度正規化的來源節點；B站音量是元素層級，且在來源之前）。
6. **是否有互相覆蓋／不同步／抵銷？** 未觀察到；學習只影響未來目標，護欄不隨滑桿反向補償。
