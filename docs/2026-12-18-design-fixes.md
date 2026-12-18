# 2026-12-18 設計修正（3.4.0）

對應 `TODO-3.4.0.md` 的 T1～T5。

## T1 隱式學習步長 0.5
- **問題**：用網站音量鍵調 d dB，目標就移動整整 d dB；連續調整再放大 1.5 倍，校準誤差被一比一寫進模型。
- **根因**：隱式學習與顯式表態共用 `learn()` 的完整步長與 `streak` 放大。
- **改了什麼**：`core.js` 新增 `LEARN_IMPLICIT_STEP = 0.5`；`content.js` 的 `commitVol()` 改傳 `delta * LEARN_IMPLICIT_STEP`、`streak = 0`；`volStreak` 照舊累計，`nudge()` 不變。

## T2 護欄可回補（不超過鎖定增益）
- **問題**：`gOff` 只減不增，中段大聲後永久殘留 −5.2 dB，長影片每次爆音都再棘輪一階。
- **根因**：護欄沒有回補機制。
- **改了什麼**：`core.js` 新增 `guardRecover()`（距上次觸發滿 8 秒、`drift <= 4.5` dB 時每秒最多回補 1 dB、上限 0）；`content.js` 鎖定後在護欄之後呼叫，有變化就 `rampTo(..., 1.0)`，並在觸發時重設回補計時。

## T3 鎖定後場景切換不改增益
- **問題**：鎖定後 `decide()` 仍每 5 秒評估，場景一換 `setScene()` 就 `rampTo()`，違反「開頭校準、之後鎖定」。
- **根因**：鎖定後仍讓 `this.scene` 驅動目標響度與增益計算。
- **改了什麼**：鎖定當下記下 `lockScene`（`reset()` 清除）；鎖定後 `refreshTarget()`／`gainTargetFor()` 用 `lockScene`，`setScene()` 只更新顯示／學習歸屬與 `shaper.curve`，不 `rampTo`；`retarget()` 維持可行。順便更正 `AGENTS.md` 對 `tauDown/tauUp` 的敘述（仍在用）。

## T4 換片與開場保護斜坡立即到位
- **問題**：`reset()` 以 τ=0.2 秒慢慢落到 −9 dB、建構子再從 0 dB 以 τ=0.15 秒落下，大聲開場前幾拍沒被保護到。
- **根因**：起始壓低值也走漸變。
- **改了什麼**：`reset()` 改用 `cancelScheduledValues` + `setValueAtTime(db2lin(START_DB))` 並同步 `gT/g`；建構子改 `gain.value = db2lin(START_DB)`、`g = START_DB`。

## T5 DRM／EME 媒體不接管
- **問題**：`canHook` 沒排除受 EME 保護的媒體，接管後可能整支無聲且無法復原。
- **根因**：只檢查 CORS／來源，未看 `el.mediaKeys`。
- **改了什麼**：`canHook(el)` 開頭加 `if (el.mediaKeys) return false;`，`skipReason` 沿用 `unsupported`；`AGENTS.md` 已知限制補一行（EME 靜音為推論、未實測）。

## 測試與版本
- `tests/core.test.js` 新增 `LEARN_IMPLICIT_STEP` 與 `guardRecover` 測試；`manifest.json` 版本改 `3.4.0`。
