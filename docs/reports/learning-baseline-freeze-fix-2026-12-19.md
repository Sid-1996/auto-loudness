# Auto Loudness 習慣基準過早凍結修正（P0，2026-12-19）

## 1. 摘要

- 專案：`D:\下載\auto-loudness`
- 分支：`main`
- HEAD：`e2b7a7d`（T7: 鎖定後約 30 秒一次性偏小聲修正）
- manifest 版本：未修改（`3.4.0`）
- 本次只修正「習慣基準（`model.base[host]`）的凍結生命週期」與其回歸測試，沒有改動學習權重、其他偏移層級、音訊增益或 B 站接管邏輯。
- 未 commit、未 push、未重置或遷移任何使用者資料。
- 測試：`node tests/core.test.js` → **89 項通過、0 項失敗**（修正前 79 項）。

## 2. 原始根因與重現條件

### 根因

`core.js` 的 `applyLearn()` 只要遇到非零的有效調整，就會無條件執行：

```js
m.base[host] = m.base[host] || { xs: [], v: null, frozen: false };
m.base[host].frozen = true;
```

但 `content.js` 的 `recordBaseline()` 需要至少 3 筆樣本才會算出 `v`（中位數），6 筆才自然凍結；而且它一看到 `frozen` 就直接 return（外層與內層各一次）。

### 重現條件

1. 某網站尚未累積 3 支影片的習慣基準樣本（`v === null`）。
2. 使用者第一次按彈窗的「這支太大聲／太小聲」或做一次有效的網站音量調整。
3. `applyLearn()` 把 `base[host]` 建成 `{ xs: [], v: null, frozen: true }`。
4. 之後 `recordBaseline()` 永久跳過該網站，`v` 永遠是 `null`，自動目標長期退回預設基準，彈窗卻可能顯示已定案。

## 3. 修正前後的狀態轉換

### 修正前

| 事件 | `v` | `frozen` | 後果 |
|---|---|---|---|
| 初始 | `null` | `false` | 正常觀察 |
| 第 1 次有效調整 | `null` | **`true`** | 永久停止觀察 |
| 後續樣本 | `null` | `true` | 被跳過，永遠無法建立 `v` |
| 3 筆樣本（無調整） | 有值 | `false` | 正常 |
| 6 筆樣本（無調整） | 有值 | `true` | 自然凍結 |

### 修正後

| 事件 | `v` | `frozen` | `pendingFreeze` | 後果 |
|---|---|---|---|---|
| 初始 | `null` | `false` | 未設定 | 正常觀察 |
| 第 1 次有效調整（`v` 尚未建立） | `null` | `false` | **`true`** | 繼續觀察，等 `v` |
| 累積到 3 筆樣本 | **有值** | **`true`** | `true` | 同一階段建立 `v` 並凍結 |
| 第 1 次有效調整（`v` 已存在） | 保留 | **`true`** | 不變 | 立即凍結，`v` 不被覆寫 |
| 無調整累積到 6 筆 | 有值 | `true` | 未設定 | 維持原本的自然凍結 |

## 4. 採用的資料欄位／狀態設計及理由

在每個 `base[host]` 記錄新增一個 additive 欄位：

```js
{ xs: [...], v: -19.5 | null, frozen: bool, pendingFreeze?: bool }
```

- `pendingFreeze === true` 表示「使用者已經表達偏好，等習慣基準一建立就凍結」。
- `frozen` 只在 `v !== null` 時才會被設為 `true`，因此正常流程不再產生 `frozen=true, v=null`。
- 欄位缺省即 `false`，舊資料不需要版本遷移；`pruneModel()` 的既有上限與格式不受影響。
- 只改基準的生命週期，不動 `g/s/p/h/hs` 偏移、權重或限幅。

`core.js` 新增兩個可測試的純函式：

- `freezeBaseline(m, host)`：有效調整時呼叫。`v` 已存在 → `frozen = true`；否則 → `pendingFreeze = true` 且確保 `frozen` 不為 `true`。
- `baselineSample(b, L)`：累積一筆樣本。維持 3 筆建立 `v`、6 筆自然凍結；若 `pendingFreeze` 且 `v` 已建立，同一階段凍結。已凍結（且 `v` 有值）時不再累積。

`content.js` 的 `recordBaseline()` 改為呼叫 `baselineSample()`；外層的提前返回條件由 `frozen` 改為 `frozen && v != null`。

## 5. 舊版 `frozen=true, v=null` 資料的相容處理

舊資料可能在修正前就進入 `frozen=true, v=null`。本次不刪除、不清空既有資料：

- `baselineSample()` 遇到 `frozen && v == null` 時，先把 `frozen` 改成 `false`、記下 `pendingFreeze = true`，保留 `xs`，繼續累積。
- `freezeBaseline()`（下一次有效調整）也會做同樣的正規化。
- 舊樣本會在達到 3 筆時建立 `v`，並立即凍結；不會要求使用者再調整一次。
- 不會覆寫已存在的 `v`，也不會清除任何既有樣本。

這是狀態修復，不是資料重置；`xs`、既有 `v`（若有）與其他學習層級都保持原樣。

## 6. 修改檔案與重要函式

| 檔案 | 修改 |
|---|---|
| `core.js` | `applyLearn()` 改呼叫 `freezeBaseline()`；新增 `freezeBaseline()`、`baselineSample()`；`seedDeviceModel()` 複製 `pendingFreeze`；更新 exports |
| `content.js` | 匯入 `baselineSample`；`recordBaseline()` 改用純函式，提前返回條件改為 `frozen && v != null` |
| `tests/core.test.js` | 更新原 `applyLearn` 測試中「第一次學習就 frozen」的錯誤斷言；新增「習慣基準：凍結生命週期」10 項回歸測試 |

未修改：`mainworld.js`、增益／護欄演算法、`manifest.json`、UI、使用者學習資料。

## 7. 新增測試案例與結果

新增 group「習慣基準：凍結生命週期」：

1. 尚未建立基準時，第一次有效偏好調整不會永久凍結（`v=null`、非 `frozen`、`pendingFreeze=true`）。
2. 已有有效基準時，調整後立即凍結且保留 `v`。
3. 基準未建立前調整，後續樣本達到 3 筆仍能建立 `v`。
4. pending freeze：建立 `v` 的同一階段就凍結，不必再調整一次；凍結後不再累積。
5. 沒有調整時自然累積到 6 筆才凍結。
6. 零值／`NaN`／`undefined` 調整不會觸發凍結，也不會建立基準記錄。
7. 耳機與喇叭的基準凍結互不影響（一個裝置的 pending 不會凍結另一個裝置）。
8. `seedDeviceModel` 會帶入 `pendingFreeze`，且裝置副本與共用資料不共用物件。
9. 舊資料 `frozen=true, v=null`：保留樣本、繼續觀察，建立 `v` 後凍結。
10. 舊資料 `frozen=true, v=null`：再次調整不會留下 `frozen=true`，且不清除既有樣本。

## 8. 完整測試結果

```
node tests/core.test.js
[OK] 89 項通過，0 項失敗
```

- `node --check core.js` → 無語法錯誤
- `node --check content.js` → 無語法錯誤
- `node --check tests/core.test.js` → 無語法錯誤
- `node tests/sound-check.js` → 三個合成音正常輸出（speech -19.8 LUFS、music -20.5 LUFS、action -25.6 LUFS），WAV 寫到 `%TEMP%`
- 專案沒有 `package.json`／建置流程，沒有其他測試命令。

## 9. Chrome DevTools MCP 使用情況

**未使用。** 本次修正集中在 `core.js` 的純資料生命週期，已由 Node 單元測試直接重現與覆蓋。使用 DevTools 會需要操作使用者目前的 Chrome 設定檔與 B 站學習資料，而任務明確要求不清除 storage、不重置學習資料；因此沒有為了形式上的驗證去動真實資料。實機行為留在下一節由使用者驗收。

## 10. 尚未完成的實機驗收項目

- 在 Chrome 實際載入擴充功能，於一個「尚未建立 3 筆基準」的網站做一次彈窗 ±2 dB 調整，確認彈窗在後續 3 支影片後顯示基準已建立並定案。
- 確認舊版留下的 `frozen=true, v=null` 資料（若使用者機器上有）在下一支影片後能建立 `v`。
- 插拔耳機／喇叭，確認一個裝置的調整不會凍結另一個裝置的基準。
- B 站換片與音訊接管流程回歸（本次未改動相關程式，但屬任務要求的回歸風險）。

## 11. 回歸風險及限制

- **裝置隔離**：`base` 寫在 `deviceModelRef()` 回傳的裝置 profile；`seedDeviceModel()` 只在第一次切換裝置時複製當下的 `pendingFreeze`／`frozen`，之後各自獨立。既有裝置隔離測試與新增測試都通過。
- **資料繼承**：`modelForDevice()` 的 fallback、`bias`／`vm` 共用行為未改動。
- **正常流程**：無調整時仍是 3 筆建立 `v`、6 筆凍結。
- **已建立基準後**：調整仍立即凍結，且 `v` 不會被後續樣本覆寫。
- **目標計算**：`baseFor()`／`resolveTarget()` 不受影響，只讀 `v`。
- **B 站換片修正**：未觸碰 `mainworld.js`、接管或自癒邏輯。
- **已知限制**：`pendingFreeze` 是新增的持久欄位；舊資料缺省視為 `false`。若使用者同時在多個分頁／frame 寫入同一個 `model`，既有的讀取－修改－寫回競態仍存在（審查報告中的 P2），不在本次範圍。
- **UI 文案**：彈窗在 `pendingFreeze` 且 `v` 尚未建立時，仍顯示一般的「觀察中／再看 N 支影片」，尚未加入「建立後將定案」的專屬文案；本次刻意不改 UI。
