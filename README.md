<div align="center">

# Auto Loudness

**自動響度標準化・自動音量調整・音量平衡 — Chrome / Edge 擴充功能（Manifest V3）**

看影片不用再一直手動調音量：影片一開頭自動把音量校準到你舒服的程度，之後整支影片鎖定，不再忽大忽小。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Latest release](https://img.shields.io/github/v/release/Sid-1996/auto-loudness?color=brightgreen)](https://github.com/Sid-1996/auto-loudness/releases/latest)
[![Chrome 111+](https://img.shields.io/badge/Chrome-111%2B-informational)](https://www.google.com/chrome/)

[功能](#功能) · [安裝](#安裝開發者模式載入未封裝) · [常見問題](#常見問題-faq) · [隱私](#隱私) · [English](#english) · [官網](https://sid-1996.github.io/auto-loudness/)

</div>

[![Auto Loudness 工具列彈窗（深色模式）：即時響度、目標、增益與學習進度](preview/popup-dark.png)](preview/popup-dark.png)

## 為什麼需要

- 有些影片特別大聲，要手動調小；看下一支又太小聲，要再調大。

Auto Loudness 會用 **BS.1770 響度量測（LUFS）** 算出每支影片「內容本身有多大聲」，在開頭約 3 秒內校準好增益並鎖定。鎖定後不會依內容強弱改變增益，保留影片與音樂原本的動態。

## 功能

- **開頭校準、之後鎖定**：新影片先以 3 秒內的開頭校準決定固定增益（取有效區塊中位數，片頭短促音效不會主導；低網站音量也會補償）。鎖定後不壓爆音、不追蹤段落響度，保留原始強弱起伏。
- **播放中保留原始動態**：鎖定後不因高潮、爆音或安靜段落改變增益，也不做軟限幅或壓縮。若峰值超過數位滿刻度，輸出端仍可能削波；可用網站音量或彈窗微調整體音量。
- **BS.1770 響度量測**：K 加權、絕對／相對門檻（`core.js` 純邏輯，附 Node 測試）。
- **目標音量由你掌控**：音量測試頁播放測試音（人聲／爆炸等真實錄音，缺少音檔才用合成音），調到你覺得舒服的音量後存成目標；也可直接輸入數值。沒設定時依使用習慣自動推算。
- **越用越貼合**：從你手動調整音量的行為學習（全站／場景／時段／網站／網站×場景，隱式＋顯式），並在彈窗透明顯示基準、偏移與觀察進度。學習資料只存在你的瀏覽器。
- **場景辨識**：依標題／頻道／網址／音訊特徵判斷 人聲教學／音樂／遊戲動作／短影音，用於開頭校準與顯示；可選用本機 Ollama 或 OpenAI 相容服務（不啟用就不會為了場景辨識連網）。
- **網站衝突相容**：B站（bilibili）播放器內建的「響度正規化」會接管同一個 `<video>`；`mainworld.js` 讓它改用靜音替代節點，播放器能正常換片、聲音仍由本擴充輸出。
- **耳機／喇叭分開記住**：在彈窗的「現在用什麼聽」選一次，耳機和喇叭各自記住目標響度與學習到的偏好。瀏覽器不提供「現在輸出到哪個裝置」的資訊，所以無法自動判定；擴充功能會偵測裝置變動（插拔耳機、接上藍牙…），在播放中的頁面提醒你一鍵切換（可關閉）。
- **直播不誤學**：直播（長度無限）的音量本來就忽大忽小，不會被拿去學習慣基準或片頭偏差；一般影片照常越用越貼合。
- **換片看門狗**：只有「影片播放頁 → 另一支影片播放頁」且原本有影片在播時才啟動；網址換了但標題、主影片超過約 10 秒都沒更新，而且舊影片也已經停住不動（播放器真的卡死）時，才在頁面右下角給一個一鍵「重新整理」提示，不會自動重載打斷你。舊影片還正常在播（例如 B站 網址先變、內容稍後才換）不會誤報。
- **目標透明化與建議**：「為什麼是這個音量？」可展開基準＋場景修正＋各層學習偏移的算式；連續往同方向調整 3 次以上時，彈窗直接建議新目標並可一鍵套用。
- **沒生效時說清楚**：彈窗會分辨「網站先接管了音訊」「需要先點一下頁面」「來源不支援」「有影音但還沒播放」「這個頁面沒有影音」等原因並給白話說明。
- **彈窗**：即時狀態、這支太大聲／太小聲一鍵微調、現在用什麼聽（喇叭／耳機）、網站開關、場景固定、重設。
- **音量測試頁**與**首次設定引導頁**（自動啟動、釘選、舒適音量、無痕、進階）。
- **版本更新提示**：GitHub 有新 Release 時在工具列圖示與彈窗提示；**不自動更新、不自動下載**，由你自己下載新版重新載入。

## 適用對象與網站

- 常看 B站（bilibili.com）、YouTube 或各種線上課程、直播回放、動漫、短片的人。
- 筆電喇叭、耳機、外接喇叭切換使用，常常覺得每支影片音量不一致的人。
- 嫌「手動拉系統音量」麻煩、想一次設定好就自動處理的人。

> 技術上任何用 `<video>` / `<audio>` 播放的網站都支援（跨來源有 CORS 的來源）；部分網站若自行接管音訊或使用 DRM 則會自動略過。

## 安裝（開發者模式載入，未封裝）

1. 下載本倉庫，或到 [Releases](https://github.com/Sid-1996/auto-loudness/releases/latest) 下載 `auto-loudness-x.y.z.zip` 並解壓縮到一個資料夾（資料夾內要直接看得到 `manifest.json`）。
2. 開啟 Chrome 的 `chrome://extensions`。
3. 打開右上角「開發人員模式」。
4. 點「載入未封裝項目」，選擇這個資料夾。
5. 重新整理一個有影片的頁面，開始播放。

> 需求：Google Chrome **111 以上**（`mainworld.js` 使用 MV3 的 `world: "MAIN"`）。
>
> 修改檔案後，請到 `chrome://extensions` 按「重新載入」，並重新整理分頁；Chrome 會快取未封裝擴充功能的程式碼。

### 開頭全自動（可選）

有些情況下 Chrome 會要求先互動頁面，AudioContext 才能啟動；擴充功能會等待頁面互動後再接管。引導頁也提供選用的全自動方式：

- **Windows 全自動模式（選用）**：引導頁腳本會建立專用桌面捷徑並保留 Chrome 原捷徑參數；使用者需完全關閉 Chrome，再用新捷徑重新開啟。啟動參數會允許所有網站有聲自動播放。
- **立即檢測**：由擴充功能開一個測試分頁實際探測，回報目前是否已可全自動啟動。

## 使用方式

| 頁面 | 做什麼 |
|---|---|
| 工具列彈窗 | 看目前場景、目標響度、量到的內容響度、實際增益、目標算式；「這支太大聲／太小聲」微調 +/-2 dB；選擇現在用什麼聽；網站開關、場景固定、重設學習 |
| 音量測試（`calibrate.html`） | 播放測試音（真實錄音，缺檔才用合成音），調到你舒服的音量並存成目標 |
| 引導頁（`welcome.html`） | 首次安裝／更新時開啟：自動啟動、釘選圖示、舒適音量、無痕、進階 |
| 進階設定（`options.html`） | 停用網站、場景固定、目標響度（含開啟音量測試）、輸出裝置、LLM 場景分類（Ollama／OpenAI 相容）、版本與更新、檢視學到的資料 |

## 常見問題 FAQ

**Q：為什麼有些影片音量特別大聲或特別小聲？**
不同來源的母帶響度差很多（從 -30 LUFS 到 -8 LUFS 都有）。本擴充量測內容響度後，把每支影片校正到你的目標響度。

**Q：播放中為什麼不再自動調音量？**
這是刻意設計：播放中持續變動會變成干擾。只在影片開頭校準一次並鎖定；想再調可以用彈窗的「這支太大聲／太小聲」，它也會被學起來。

**Q：支援 B站（bilibili）嗎？同一分頁換片會卡住嗎？**
支援。B站 播放器內建的響度正規化會和本擴充搶同一個 `<video>`；`mainworld.js` 已處理這個衝突，換片、自動播放都正常（見 [docs/](docs/) 的根因報告）。

**Q：支援 YouTube、Netflix、Disney+ 嗎？**
YouTube 可用。有 DRM 的串流服務（Netflix、Disney+ 等）通常會擋外部音訊接管，這類網站會自動略過，不會把聲音弄成靜音。

**Q：會不會把資料傳到網路上？**
不會。設定、學習資料、影片記憶只存在本機的 `chrome.storage.local`。只有你主動啟用 LLM 場景分類時，才會把主機名／標題／頻道送到你自己設定的本機 Ollama 或端點。

**Q：彈窗顯示「網站自己接管了音訊」是什麼意思？**
該網站在本擴充之前就先接管了播放器的音訊，為避免衝突，這支影片會略過處理；重新整理頁面會再試一次。

**Q：要錢嗎？**
不用。專案以 [MIT License](LICENSE) 開源，沒有廣告、沒有付費功能。

**Q：和「音量平衡／Volume Booster」類的擴充有什麼不同？**
本擴充不是把整體音量調大，而是用 BS.1770 量測每支影片的內容響度，依你的聽感目標做校正，並且會學習你的調整習慣。

## 隱私

- 學習資料、設定、影片記憶全部只存在本機的 `chrome.storage.local`。
- 除你主動啟用的 LLM 場景分類（送到你自己設定的本機 Ollama 或端點）與版本更新檢查（只向 GitHub Releases 查詢最新版本，不傳送任何使用資料）之外，不連任何網路。
- 權限只有 `storage`、`alarms` 與 `<all_urls>`（`alarms` 用於定期檢查新版本；`<all_urls>` 是為了在所有影音網站上量測與接管媒體元素）。
- 完整 [隱私權政策](https://sid-1996.github.io/auto-loudness/privacy.html)。

## 檔案結構

| 檔案 | 用途 |
|---|---|
| `manifest.json` | MV3 資訊；`content_scripts` 含一個 MAIN world（`mainworld.js`）與一個擴充世界（`core.js`＋`content.js`） |
| `core.js` | 純邏輯核心（無瀏覽器 API）：響度計算、學習權重、目標響度、場景評分與防抖動、漸變數學、版本比較、輸出裝置設定檔 |
| `content.js` | 核心：量測、開頭校準並鎖定、學習、場景辨識、接管媒體元素、自癒、換片看門狗、輸出裝置變動偵測與切換提醒、彈窗訊息 |
| `mainworld.js` | MAIN world：攔截 `createMediaElementSource`，網站搶先／重複接管同一元素時給它靜音替代節點 |
| `background.js` | service worker：選用 LLM 分類、安裝引導、工具列徽章、自動播放檢測、版本更新檢查（只提醒，不下載） |
| `ui.css` / `ui.js` | 共用設計系統（色彩、深淺色、元件、刻度尺與增益條繪製） |
| `popup.html/js` | 工具列彈窗（含現在用什麼聽、新版本提醒與贊助連結） |
| `welcome.html/js` | 首次安裝／更新引導頁，含可選的 Windows 自動播放一鍵設定 |
| `calibrate.html/js` | 音量測試頁（真實錄音測試音，缺檔才用合成音；目標存到目前指定的輸出裝置） |
| `options.html/js` | 進階設定：停用網站、場景固定、目標響度、輸出裝置、LLM、版本與更新、檢視學到的資料 |
| `icons/` | 擴充功能圖示（16/32/48/128） |
| `tests/core.test.js` | 單元測試（Node、零外部依賴） |
| `docs/` | 問題根因與修復報告 |
| `preview/` | 介面截圖（深色／淺色） |

## 開發與測試

沒有建置流程：直接改檔 → `chrome://extensions` 重新載入 → 重新整理分頁。

```powershell
node tests/core.test.js      # 單元測試（Node 內建 assert，零外部依賴）
node --check content.js      # 語法檢查
```

除錯：

- DevTools Console 過濾 `[AutoLoudness]`（`hooked`、`scene →`、`locked`、`learned`、`skip`、`heal:`、`watchdog`）。
- 在任一分頁 Console 執行 `__ALD()`：顯示 AudioContext 狀態與每個媒體元素的階段、增益、是否卡住。

更多細節、已知限制與開發注意事項見 [`AGENTS.md`](AGENTS.md)；問題根因報告見 [`docs/`](docs/)。

## English

**Auto Loudness** is a free, open-source Chrome extension (Manifest V3) that performs **automatic loudness normalization and volume leveling** for video and audio on any website (Bilibili, YouTube, online courses, web players).

- Measures content loudness with **BS.1770 / LUFS** (K-weighted, gated).
- **Calibrates once at the start, then locks the gain** — no constant pumping while you watch.
- Learns your listening habits locally (site / scene / time-of-day offsets) and adapts to your target loudness.
- Scene detection for speech, music, action and short clips; optional local LLM classification via Ollama.
- Zero external dependencies, no build step. Load unpacked from `chrome://extensions` (Chrome 111+).
- All data stays on your device; the only network calls are the optional GitHub release check and your own LLM endpoint (if enabled).

Keywords: automatic volume control, loudness normalization, volume equalizer, LUFS meter, BS.1770, Web Audio API, GainNode, bilibili volume, youtube volume leveling, Chrome extension.

## 作者與贊助

作者：[Sid-1996](https://github.com/Sid-1996)（Sid）。如果這套工具對你有幫助，歡迎小額贊助支持後續開發：

| ECPAY | PayPal |
| :---: | :---: |
| [贊助](https://p.ecpay.com.tw/E0E3A) | [贊助](https://www.paypal.com/ncp/payment/GJS4D5VTSVWG4) |

選項頁底部與工具列彈窗也有相同的贊助連結。

## 授權

[MIT License](LICENSE) © 2026 Sid
