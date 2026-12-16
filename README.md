# Auto Loudness

瀏覽器內的**自動響度標準化**擴充功能（Chrome Manifest V3）。

影片一開頭就把音量調到使用者覺得舒服的程度，之後整支影片不再隨著音量起伏而變動。

解決的痛點：有些影片特別大聲要手動調小，看下一支又太小聲要調大。

![popup](preview/popup-dark.png)

## 功能

- **開頭校準、之後鎖定**：新影片先以 3 秒內的開頭校準決定增益，鎖定後不再漂移；唯一的例外是「護欄」（內容忽然比預期大聲很多時只往下壓、有冷卻時間、可關閉）。
- **BS.1770 響度量測**：K 加權雙聲道、絕對／相對門檻（`core.js` 純邏輯，附 Node 測試）。
- **目標響度由你掌控**：音量測試頁可以合成測試音，找出舒服的音量後存成目標；也可以直接輸入數值。沒設定時依使用習慣自動推算。
- **越用越貼合**：從你手動調整音量的行為學習（全站／場景／時段／網站／網站×場景，隱式＋顯式），並在彈窗透明顯示基準、偏移與觀察進度。
- **場景辨識**：依標題／頻道／網址／音訊特徵判斷 人聲教學／音樂／遊戲動作／短影音，各自有不同增益上限與軟限幅；可選用本機 Ollama 或 OpenAI 相容服務（不啟用就完全不連網）。
- **彈窗**：即時狀態、這支太大聲／太小聲一鍵微調、網站開關、場景固定、護欄開關、重設。
- **音量測試頁**與**首次設定引導頁**（自動啟動、釘選、舒適音量、無痕、進階）。
- **網站衝突相容**：B站播放器內建的「響度正規化」也會接管同一個 `<video>`；`mainworld.js` 會讓它改用靜音替代節點，播放器能正常換片、聲音仍由本擴充輸出。

## 安裝（開發者模式載入，未封裝）

1. 下載本倉庫，或到 [Releases](https://github.com/Sid-1996/auto-loudness/releases/latest) 下載 `auto-loudness-x.y.z.zip` 並解壓縮到一個資料夾。
2. 開啟 Chrome 的 `chrome://extensions`。
3. 打開右上角「開發人員模式」。
4. 點「載入未封裝項目」，選擇這個資料夾。
5. 重新整理一個有影片的頁面，開始播放。

> 需求：Google Chrome **111 以上**（`mainworld.js` 使用 MV3 的 `world: "MAIN"`）。
>
> 修改檔案後，請到 `chrome://extensions` 按「重新載入」，並重新整理分頁；Chrome 會快取未封裝擴充功能的程式碼。

### 開頭全自動（可選）

Chrome 規定頁面未被互動前 AudioContext 無法啟動，因此有些網站第一次需要先點一下頁面才會開始處理。引導頁提供：

- **一鍵腳本**：在 Chrome 捷徑加上 `--autoplay-policy=no-user-gesture-required`（詳見引導頁）。
- **立即檢測**：由擴充功能開一個測試分頁實際探測，回報目前是否已可全自動啟動。

## 隱私

- 學習資料、設定、影片記憶全部只存在本機的 `chrome.storage.local`。
- 除你主動啟用的 LLM 場景分類（送到你自己設定的本機 Ollama 或端點）之外，不連任何網路。
- 權限只有 `storage` 與 `<all_urls>`（後者是為了在所有影音網站上量測與接管媒體元素）。

## 檔案結構

| 檔案 | 用途 |
|---|---|
| `manifest.json` | MV3 資訊；`content_scripts` 含一個 MAIN world（`mainworld.js`）與一個擴充世界（`core.js`＋`content.js`） |
| `core.js` | 純邏輯核心（無瀏覽器 API）：響度計算、學習權重、目標響度、場景評分與防抖動、漸變數學 |
| `content.js` | 核心：量測、校準、學習、場景辨識、接管媒體元素、護欄、自癒、彈窗訊息 |
| `mainworld.js` | MAIN world：攔截 `createMediaElementSource`，網站搶先／重複接管同一元素時給它靜音替代節點 |
| `background.js` | service worker：選用 LLM 分類、安裝引導、工具列徽章、自動播放檢測 |
| `ui.css` / `ui.js` | 共用設計系統（色彩、深淺色、元件、刻度尺與增益條繪製） |
| `popup.html/js` | 工具列彈窗 |
| `welcome.html/js` | 首次安裝／更新引導頁與自動播放設定 |
| `calibrate.html/js` | 音量測試頁（合成測試音） |
| `options.html/js` | 進階設定：停用網站、LLM、檢視學到的資料 |
| `icons/` | 擴充功能圖示（16/32/48/128） |
| `tests/core.test.js` | 單元測試（Node、零外部依賴） |
| `docs/` | 問題根因與修復報告 |
| `preview/` | 介面截圖 |

## 開發與測試

沒有建置流程：直接改檔 → `chrome://extensions` 重新載入 → 重新整理分頁。

```powershell
node tests/core.test.js      # 單元測試（Node 內建 assert，零外部依賴）
node --check content.js      # 語法檢查
```

除錯：

- DevTools Console 過濾 `[AutoLoudness]`（`hooked`、`scene →`、`locked`、`guard`、`learned`、`skip`、`heal:`）。
- 在任一分頁 Console 執行 `__ALD()`：顯示 AudioContext 狀態與每個媒體元素的階段、增益、是否卡住。

更多細節、已知限制與開發注意事項見 [`AGENTS.md`](AGENTS.md)；問題根因報告見 [`docs/`](docs/)。

## 授權

[MIT License](LICENSE) © 2026 Sid
