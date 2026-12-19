# Auto Loudness pendingFreeze 最後邊界修正（2026-12-19）

## 1. 摘要

- 專案：`D:\下載\auto-loudness`
- 分支：`main`
- HEAD：`e2b7a7d`（T7: 鎖定後約 30 秒一次性偏小聲修正）
- manifest 版本：未修改（`3.4.0`）
- 前置報告（未覆蓋）：
  - `docs/reports/learning-data-lifecycle-audit-2026-12-19.md`
  - `docs/reports/learning-baseline-freeze-fix-2026-12-19.md`
  - `docs/reports/learning-baseline-freeze-cleanup-2026-12-19.md`
- 測試：`node tests/core.test.js` → **95 項通過、0 項失敗**（前一輪 94 項）。
- 未 commit、未 push、未清除或遷移 Chrome Storage、未修改使用者學習資料。

## 2. 問題根因

`core.js` 的 `baselineSample()` 開頭是：

```js
if (b.frozen && b.v != null) return b;
```

對於舊資料可能存在的矛盾狀態：

```js
{ xs: [-22, -20, -18], v: -20, frozen: true, pendingFreeze: true }
```

程式會直接返回，`pendingFreeze` 永遠不會被正規化為 `false`。這與目前定義的語意（成功凍結後不得殘留 pending）不一致。此狀態不影響當前任何功能（`pendingFreeze` 只影響基準取樣與裝置副本複製），但會讓資料語意持續矛盾。

## 3. 修改位置與實際行為

`core.js` → `baselineSample()`：

```js
// 已凍結且 v 有效：不再取樣；順便把舊資料可能殘留的 pending 正規化掉
if (b.frozen && b.v != null) { b.pendingFreeze = false; return b; }
```

- `pendingFreeze` 設為 `false`。
- 不新增樣本、不改 `xs`、不改 `v`、不改 `frozen`。
- 其他生命週期完全未動：`v` 未建立時只設 pending；第 3 筆建立 `v` 時 pending 凍結並清除；已有 `v` 時調整立即凍結；無調整時第 6 筆自然凍結；`frozen=true, v=null` 保留樣本繼續觀察。

## 4. 新增測試

`tests/core.test.js`，group「習慣基準：pendingFreeze 成功凍結後清除」新增一項獨立測試：

`舊資料 frozen=true、v 有值、pendingFreeze=true：只清除 pending，不動其他資料`

測試資料直接就是矛盾狀態 `{ xs: [-22, -20, -18], v: -20, frozen: true, pendingFreeze: true }`，呼叫 `baselineSample(b, -5)` 後驗證：

- `pendingFreeze === false`
- `frozen === true`
- `v === -20`
- `xs` 與呼叫前完全相同（`deepEqual`，沒有新增樣本）

沒有刪除、弱化或修改前兩輪既有測試。

## 5. 全部驗收命令結果

| 命令 | 結果 |
|---|---|
| `node tests/core.test.js` | **95 項通過、0 項失敗**（exit 0） |
| `node --check core.js` | 通過（exit 0） |
| `node --check content.js` | 通過（exit 0） |
| `node --check tests/core.test.js` | 通過（exit 0） |
| `node tests/sound-check.js` | 通過（exit 0）：speech -19.8 LUFS、music -20.5 LUFS、action -25.6 LUFS；WAV 寫到 `%TEMP%` |

專案沒有 `package.json`／建置流程，沒有其他測試命令。

## 6. 舊資料相容性

- 不刪除、不清空任何既有 `xs`、`v`、`frozen`。
- `frozen=true, v=null` 仍在下一筆樣本時轉為 pending，保留樣本繼續觀察，建立 `v` 後凍結並清除 pending。
- `frozen=true, v` 有值、`pendingFreeze=true` 的矛盾殘留，會在下一筆樣本經過 `baselineSample()` 時只清除 pending；在此之前該欄位不被其他邏輯使用，不需資料遷移。
- 裝置隔離不變：每個耳機／喇叭 profile 的 `base` 各自獨立，`seedDeviceModel()` 仍在第一次切換時複製欄位。

## 7. Git 狀態與非預期修改

- 分支 `main`，HEAD `e2b7a7d`。
- 未 commit、未 push。
- 工作目錄：
  - `M core.js`
  - `M content.js`（前兩輪的 P0 修正，本輪未再修改）
  - `M tests/core.test.js`
  - `?? docs/reports/`（未追蹤資料夾，含所有報告）
- 沒有非預期修改；未動 `manifest.json`、`mainworld.js`、UI 或其他學習邏輯。

## 8. 限制

- 未做 Chrome 實機驗收；本輪為純狀態正規化，已由 Node 單元測試直接覆蓋矛盾狀態。
- 多分頁／多 frame 的 storage 讀取－修改－寫回競態仍為既有 P2，不在本次範圍。
