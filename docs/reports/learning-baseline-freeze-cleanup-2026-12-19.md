# Auto Loudness pendingFreeze 成功凍結後的狀態收尾（2026-12-19）

## 1. 摘要

- 專案：`D:\下載\auto-loudness`
- 分支：`main`
- HEAD：`e2b7a7d`（T7: 鎖定後約 30 秒一次性偏小聲修正）
- 前置報告：`docs/reports/learning-baseline-freeze-fix-2026-12-19.md`（本次未覆蓋）
- manifest 版本：未修改（`3.4.0`）
- 本次只補齊 `pendingFreeze` 成功轉為 `frozen=true` 後的狀態清理，沒有改動音訊增益、`mainworld.js`、UI、manifest 或其他學習層級。
- 未 commit、未 push、未清除 Chrome Storage、未遷移或重置任何資料。
- 測試：`node tests/core.test.js` → **94 項通過、0 項失敗**（前一輪 89 項）。

## 2. 修改前問題

前一輪修正引入 `pendingFreeze`：使用者在意義基準 `v` 尚未建立前調整偏好時，先記錄「等待凍結」，等第 3 筆樣本建立 `v` 時再凍結。但成功凍結的路徑只設定了 `frozen = true`，沒有清除 `pendingFreeze`：

- `baselineSample()`：`pendingFreeze && v != null` → `frozen = true`，`pendingFreeze` 仍為 `true`。
- `freezeBaseline()`：`v` 已存在 → `frozen = true`，若先前有 `pendingFreeze` 也會留著。
- 舊資料 `frozen=true, v=null` 的修復路徑：先轉成 `pendingFreeze = true`，建立 `v` 後凍結，`pendingFreeze` 仍為 `true`。

結果是資料出現「已凍結但仍標示等待凍結」的矛盾狀態。目前程式沒有其他邏輯會因此重複動作，但這是可誤導後續維護與診斷的殘留狀態。

## 3. 最終欄位語意與狀態轉換

### 欄位語意

`model.base[host]`（每個裝置 profile 內各一份）：

```js
{ xs: number[], v: number | null, frozen: boolean, pendingFreeze: boolean }
```

- `pendingFreeze === true`：使用者已表達偏好，但 `v` 尚未建立；一旦建立 `v` 就凍結。
- `frozen === true`：基準已定案。正常流程下必定同時有 `v !== null`。
- **成功凍結時一律把 `pendingFreeze` 設為 `false`**（本專案統一的表示方式；缺省欄位視為 `false`，不混用「刪除欄位」與「設 false」）。
- `frozen` 且 `v` 有值時不再累積樣本。

### 狀態轉換

| 事件 | `v` | `frozen` | `pendingFreeze` |
|---|---|---|---|
| 初始 | `null` | `false` | `false`（未設定） |
| 有效調整（`v` 未建立） | `null` | `false` | `true` |
| 第 3 筆樣本 | 有值 | **`true`** | **`false`** |
| 有效調整（`v` 已建立） | 保留 | **`true`** | **`false`** |
| 舊資料 `frozen=true, v=null` 第一筆樣本 | `null` | `false` | `true` |
| 舊資料修復後第 3 筆樣本 | 有值 | `true` | `false` |
| 無調整累積到第 6 筆 | 有值 | `true` | `false`（不殘留） |

## 4. 修改檔案與函式

| 檔案 | 修改 |
|---|---|
| `core.js` | `freezeBaseline()`：已有 `v` 而立即凍結時，`pendingFreeze = false`。`baselineSample()`：成功凍結（pending 或第 6 筆）時，`pendingFreeze = false`。 |
| `tests/core.test.js` | 匯入 `freezeBaseline`；新增 group「習慣基準：pendingFreeze 成功凍結後清除」共 5 項測試。未刪除或降低既有測試。 |
| `docs/reports/learning-baseline-freeze-cleanup-2026-12-19.md` | 本報告。 |

`content.js` 本次沒有再修改；工作目錄中的 `content.js` 變更來自上一輪已授權的 P0 修正。

## 5. 新增測試

1. `pending freeze 建立 v 並凍結後，pendingFreeze 不再為 true`
2. `freezeBaseline：已有有效 v 時立即凍結，不留 pending 狀態`（含原本沒有 pending 的一般情況）
3. `舊資料 frozen=true, v=null 修復成功後，pending 狀態正確清除`
4. `凍結後再次輸入樣本，不會增加 xs`
5. `自然 6 筆凍結行為不變（且不殘留 pending）`

## 6. 完整測試結果

```
node tests/core.test.js
[OK] 94 項通過，0 項失敗
```

- `node --check core.js` → 通過（exit 0）
- `node --check content.js` → 通過（exit 0）
- `node --check tests/core.test.js` → 通過（exit 0）
- `node tests/sound-check.js` → 通過（exit 0）：speech -19.8 LUFS、music -20.5 LUFS、action -25.6 LUFS，WAV 寫到 `%TEMP%`
- 專案沒有 `package.json`／建置流程，沒有其他測試命令。

## 7. Chrome DevTools MCP

**未使用。** 本次是 `core.js` 純資料狀態的收尾，已由 Node 單元測試完整覆蓋。使用 DevTools 需要操作使用者目前的 Chrome 設定檔與真實學習資料，而任務禁止清除 Storage、重置資料或以真實帳號做會污染偏好的測試；因此不為了形式驗證去動真實資料。

## 8. Git 狀態與非預期修改

- 未 commit、未 push。
- 工作目錄：
  - `M core.js`（本次 + 前一輪）
  - `M tests/core.test.js`（本次 + 前一輪）
  - `M content.js`（前一輪 P0 修正，本次未再改）
  - `?? docs/reports/`（既有未追蹤資料夾，內含前置報告與本報告）
- 沒有非預期修改；未修改 `manifest.json`、`mainworld.js`、UI 或使用者學習資料。

## 9. 舊資料相容性

- 不刪除、不清空任何既有 `xs` 或 `v`。
- 舊資料 `frozen=true, v=null` 仍會在下一筆樣本時轉為 `pendingFreeze`，保留樣本繼續觀察，建立 `v` 後凍結並清除 pending。
- 舊資料若已存在「`frozen=true`、`v` 有值、`pendingFreeze=true`」的矛盾殘留，下次有效調整或樣本處理時會透過 `freezeBaseline()`／`baselineSample()` 正規化為 `false`；在此之前該欄位不被其他邏輯使用，不會造成行為差異，也不需要資料遷移。

## 10. 限制

- 未做 Chrome 實機驗收（見第 7 節）。
- 多分頁／多 frame 同時寫入 `model` 的既有讀取－修改－寫回競態仍存在（審查報告的 P2），不在本次範圍。
