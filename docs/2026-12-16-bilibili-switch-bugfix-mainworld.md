# B站「同一分頁換片卡死」— 真正根因與修復報告（3.1.1）

- 日期：2026-12-16
- 版本：`manifest.json` 3.1.0 → **3.1.1**
- 動到的檔案：`mainworld.js`（新增）、`manifest.json`、`AGENTS.md`、本文件
- 環境：作者的真實 Chrome（已登入 B站），以 `browse` 擴充功能直接操作同一個瀏覽器；未封裝擴充功能 id `ihdagdkgmepgbmnaiopmdlefkldgigaa`
- 前置文件：`docs/2026-12-16-bilibili-switch-bugfix.md`（3.1.0 的修復）。那份把根因歸給「context 沒 running 就接管」，**本文件是更正**，見第五節。

## 一、現象

播放中（或載入後）**在同一分頁點右側推薦的另一支影片**：

- `location.href` 換成新 BV，但**頁面標題、留言、收藏夾、播放器畫面全部停在舊影片**；
- 播放區一片黑，怎麼點都沒反應（看起來像整頁死掉）；
- 只有重新整理或重開分頁才會恢復。

## 二、實測證據

### 2.1 進 B站 影片頁並播放，Console 出現（B站自己的程式碼）

```
[mobx] uncaught error in 'Reaction[Reaction]'
InvalidStateError: Failed to execute 'createMediaElementSource' on 'AudioContext':
HTMLMediaElement already connected previously to a different MediaElementSourceNode.
    at __webpack_modules__.72705.i.getAudioContext   (core.41b213bc.js:1:522034)
    at __webpack_modules__.72705.i.startLoudness      (core.41b213bc.js:1:520244)
    at __webpack_modules__.72705.i.loudnessNormalization (core.41b213bc.js:1:519883)
```

### 2.2 按下推薦影片的當下

- 網址已換成新 BV，`document.title` 仍是舊片；
- 舊 `<video>`：`emptied` → `readyState 0`、`networkState 0`、`paused`；
- DOM 出現第二個 `<video>`：新來源、`readyState 4`、**`muted: true`、`paused: true`**（新播放器沒被接上）；
- Console 多一筆：
  ```
  Uncaught (in promise) TypeError: Cannot read properties of undefined (reading 'gain')
  ```

對照：**不接管該元素時**（純頁面先把 `createMediaElementSource` 攔掉，見 3.2 驗證），同樣點推薦影片 → 標題更新、新影片自動播放、零例外。

## 三、根因（B站播放器原始碼逐段確認）

B站播放器（`s1.hdslb.com/bfs/static/player/main/core.41b213bc.js`）內建「響度正規化」`audioEffect`：

```js
getAudioContext = function () {
  var n = this.video, i = this.audioCtx;
  return r.weakMap.has(n)
    ? (this.source = r.weakMap.get(n), this.audioCtx = this.source.context)
    : (this.audioCtx = new (window.AudioContext || window.webkitAudioContext),
       this.source = this.audioCtx.createMediaElementSource(n),   // ← 這裡擲例外
       r.weakMap.set(n, this.source)),
    i !== this.audioCtx && (this.destination = this.audioCtx.destination,
                            this.gain = this.audioCtx.createGain()),
    this.audioCtx;
};
startLoudness = function (n) {
  this.noCtx() && this.getAudioContext();       // 擲 → 或 late
  var i = this.audioCtx.state, o = this.source.connectingEffect;  // this.source undefined → TypeError
  …
};
onDispose = function () { …; this.turnOffLoudnessNormalization(); };
setGain = function (n) { this.noCtx() || this.gain.gain.setTargetAtTime(…); };  // this.gain undefined → TypeError
```

也就是：

1. `getAudioContext()` **先把 `this.audioCtx` 設好，才呼叫 `createMediaElementSource`**；
   本擴充已經把該 `<video>` 接走 → 這行必擲 `InvalidStateError`；
2. 於是留下「`audioCtx` 有了、`source` 與 `gain` 沒有」的**半初始化狀態**；
3. 之後 B站 每次觸發響度正規化都在 `startLoudness`（`this.source.connectingEffect`）再擲一次；
4. **換片時要銷毀舊播放器**：`onDispose → turnOffLoudnessNormalization → setGain → this.gain.gain`
   再擲一次 → **銷毀流程中斷，舊播放器收不掉、新播放器接不上**。

> 也就是說：整頁並沒有凍結（`eval`、滾動都正常），壞的是 B站 播放器的「換片」流程；
> 使用者看到的「完全不能動」＝ 換片永遠停在半途。

## 四、修法

新增 `mainworld.js`，以 MV3 的 `world: "MAIN"` content script 在 `document_start`（比頁面任何腳本都早）攔截：

```js
proto.createMediaElementSource = function (el) {
  try { return orig.call(this, el); }
  catch (err) {
    if (!err || err.name !== 'InvalidStateError') throw err;   // 其他錯誤照樣往外拋
    const dummy = this.createGain();                            // 同一個 context
    dummy.gain.value = 0;                                       // 靜音替代節點
    return dummy;
  }
};
```

- 只有「元素已被別的 `MediaElementSource` 接走」這種**原本就會擲例外**的情況才接手，不掩蓋真正的錯誤；
- B站 的音訊圖因此能**正常建立、正常銷毀**，播放器不會卡死；
- 它拿到的是**靜音** → B站 自己的響度正規化不會與本擴充的目標響度互相打架；實際聲音仍由本擴充輸出（產品原則：目標響度由使用者掌控）；
- `content.js` 一行都沒改。

`manifest.json`：新增一個 content script（`mainworld.js`，`world:"MAIN"`），版本 3.1.1。
MAIN world content script 需要 **Chrome 111+**。

## 五、更正前置文件的判定

`docs/2026-12-16-bilibili-switch-bugfix.md` 寫「**不是例外**」——這點是錯的，例外就是主因。
該文件其他內容仍然成立且有用：

- 「context 沒進 running 就接管 → 元素永久死亡」是真的瀏覽器行為，也是 3.1.0 該修的東西；
- `el.load()` 自癒、`__ALD()` 診斷、看住 `ctx.state` 也都應該留著。

差別只在：**這一個症狀**（同分頁換片卡死）在 B站 上一律由 2.1 的例外連鎖造成。

## 六、驗證（修好之後，同一台機器、同一個分頁）

1. 影片頁播放，Console 只剩一行我們自己的相容提示：
   `[AutoLoudness] 網站重複接管同一個媒體元素 → 使用靜音替代節點（避免播放器卡死）`
   （這行同時證明「本擴充先接管、B站 拿到靜音節點」是預期中的正常狀態）
2. **沒有** `InvalidStateError`、**沒有** `reading 'gain'`；
3. 點右側推薦影片 → `document.title` 更新、只剩一個 `<video>`、`readyState 4`、`muted:false`、`paused:false`（自動播放）；
4. 換片後仍然只有一個 `video` 元素 → 同一顆 `Engine` 走 `emptied`/`loadedmetadata` → `reset()` → 重新校準，符合「開頭校準、之後鎖定」的產品原則。
5. 靜態檢查：`node --check mainworld.js` / `content.js`、`manifest.json` 可被 JSON 解析。

> 注意（未封裝擴充功能）：改完檔案一定要在 `chrome://extensions` 按「重新載入」，
> 而且 MAIN world 腳本**不會注入到已經開著的分頁**，B站 分頁要重新整理。

## 七、殘餘風險

1. **順序反過來**（網站先接走元素）時，本擴充的 `Engine` 建構會擲例外並 `skip`：不會卡死，
   但那一支影片沒有本擴充的處理，而且目前**使用者看不到原因**（彈窗只會沒有反應）。→ 見第八節。
2. B站 的響度計量（`startMeter`）現在量到靜音 → 其介面若顯示即時响度會是空值／NaN；
   不影響收聽與換片。
3. `mainworld.js` 會套用到**所有網站**（`<all_urls>`）：只影響「重複接管同一個元素」這種本來就會擲例的情形，
   其餘行為不變。
4. B站 若改寫這段播放器邏輯（改檔名／改類別），本修法仍然有效，因為攔的是瀏覽器 API，不是 B站 的函式。

## 八、下一項優化（建議）

**「接管競態」與「自癒」的可見性／低干擾化**（兩者同一個區域，都是小改動）：

- **A. 佔用競態要說出來**：`Engine` 建構失敗（元素已被網站接走）時，目前只是 `log('skip')`。
  改成記下 `skipReason='occupied'` 並在 `status`／彈窗顯示「這個網站自己接管了音訊，這支影片無法調整」，
  符合產品原則 3「需要時要主動、透明」。
- **B. 自癒分級**：現在 `healCheck()` 一律 `el.load()` —— 對 B站 這種由網站管理載入狀態的播放器，
  外部 `load()` 等於把它的緩衝與進度丟掉（可能再造成一次狀態錯亂）。
  改成：`readyState === 0`（真的沒載入）才 `load()`；其餘先用 `play()`／`resume` 嘗試。

其他候選（優先度較低）：
- 「換片看門狗」：URL 變了但頁面沒換超過 N 秒 → 頁內一鍵「重新整理」提示（這次若沒有修掉，這是安全網）。
- 效能：B站 首頁的預覽 `<video>` 也會被接管，每個引擎固定 2 × 16384 點 analyser；可考慮只在「主影片」量測。

## 九、後續：3.1.2 已實作（本節後來補上）

把上一節的 A、B 兩項做掉：

1. **佔用競態可見化**：`content.js` 的 `maybeHook` 捕捉到 `InvalidStateError` 時，改記 `skipReason = 'occupied'`；
   `status` 會回 `{skip:'occupied'}`，`popup.js` 顯示「網站自己接管了音訊（例如 B站 內建的響度正規化）…重新整理本頁會再試一次」。
2. **自癒分級**：`Engine.healCheck()` 改成兩級——停滯 ≥3 秒只 `play()` 推一下；再 6 秒仍不動且
   `readyState === 0` 才 `el.load()`（每支影片一次）；`readyState > 0` 就不動網站的載入狀態。
   換片（`reset()`）時自癒狀態全部歸零（舊版 `reloadTried` 不會歸零 → 換片後永遠無法再自癒，順手修掉）。

驗證：`node --check` 全部通過、`node tests/core.test.js` 46/46、manifest 3.1.2 可解析。
