# sounds/ — 音量測試用的音效

`calibrate.html`（音量測試）會優先播放這裡的錄音檔，找不到才用 `calibrate.js` 裡的合成音。
檔名固定：`voice.*`（① 人聲）、`music.*`（② 音樂）、`game.*`（③ 遊戲／爆炸聲）。
副檔名依序嘗試 `wav → ogg → mp3 → m4a`。

## 想換成自己的錄音

1. 用手機或麥克風錄一段自然的說話（10～30 秒就很夠，例如念一段新聞）。
2. 存成 `voice.wav`（或 ogg / mp3 / m4a）放進這個資料夾，覆蓋舊檔。
3. 到 `chrome://extensions` 按「重新載入」，再開音量測試頁。

自己錄的聲音最貼近你平常聽的內容，也比任何樣本更準。

## 目前內建的檔案

| 檔案 | 內容 | 來源與授權 |
|---|---|---|
| `voice.ogg` | Julie Etchingham 的說話樣本（23 秒，英文） | [Wikimedia Commons: Julie Etchingham voice.ogg](https://commons.wikimedia.org/wiki/File:Julie_Etchingham_voice.ogg)，CC BY-SA 4.0（由 Commons 使用者 Nederlandse Leeuw 上傳） |
| `game.ogg` | 爆炸聲（2.7 秒） | [Wikimedia Commons: Explosion 10.ogg](https://commons.wikimedia.org/wiki/File:Explosion_10.ogg)，作者 tcpp，公有領域（Public domain） |

② 音樂目前仍使用合成音（使用者確認它聽起來正常）。

授權說明：`voice.ogg` 是 CC BY-SA 4.0，散布時必須保留上面這行出處與作者；檔案的授權不會影響本擴充功能的程式碼。
