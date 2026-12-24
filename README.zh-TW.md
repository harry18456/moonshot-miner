# Moonshot Miner 🚀

Read in [English](README.md) | [中文](README.zh-TW.md)

![License](https://img.shields.io/badge/license-MIT-blue.svg)
![Version](https://img.shields.io/github/v/release/harry18456/moonshot-miner)
![CI](https://github.com/harry18456/moonshot-miner/actions/workflows/ci.yml/badge.svg)
![Platform](https://img.shields.io/badge/platform-win%20%7C%20mac%20%7C%20linux-lightgrey.svg)

> **Note**: This project was built through **Vibe Coding** with [Google DeepMind's Antigravity](https://deepmind.google/).  
> 這是一個透過與 AI 協作 (Vibe Coding) 所誕生的專案，展現了人機協作開發的樂趣與可能性。

Moonshot Miner 是一個常駐在系統匣的小型比特幣 **Solo** 挖礦程式。它用你的 CPU 直接連到 `stratum.ckpool.org` 挖礦；萬一真的挖到區塊，獎金會付到你自己的地址。

它是一張彩券，不是收入來源。開始之前，請先看[該期待什麼](#-該期待什麼)。

<p align="center">
  <img src="docs/screenshots/zh-TW-main.png" width="350" align="top" alt="挖礦中的狀態視窗">
  <img src="docs/screenshots/zh-TW-settings.png" width="350" align="top" alt="打開設定的狀態視窗">
</p>

## ✨ 功能特色

*   **真正的 Solo 挖礦**：用 Stratum V1 連到 `stratum.ckpool.org:3333`。礦池收 2% 手續費，區塊獎金的其餘部分付到你的地址。
*   **系統匣常駐**：一個小小的、永遠在最上層的狀態視窗。點系統匣圖示可以顯示或隱藏它。在 macOS 上，以及點一下圖示會打開選單的 Linux 桌面上，請用選單裡的**顯示視窗**。關掉視窗，挖礦仍會繼續。
*   **用白話說明狀態**：一行文字告訴你現在在做什麼、出問題的原因，以及什麼時候會再試。
*   **Share 紀錄**：顯示被接受與被拒絕的累計次數，以及礦池最後一次的回覆。累計次數在重新啟動後仍會保留。
*   **檢查每一份工作**：礦池送來的工作如果沒有把（幾乎全部的）區塊獎金付到你的地址，程式會直接拒絕，一次雜湊都不會算。
*   **自動復原**：斷線後自動重連，等待時間逐次拉長；連線 90 秒沒有任何資料就視為斷線；挖礦執行緒當掉會自動重啟；礦池拒絕登入時會自動重試。
*   **不輕信礦池**：Stratum 是明文傳輸，網路路徑上的任何人都能冒充「礦池」說話。礦池說的話只會出現在一個地方，並標明是**礦池訊息**。礦池送來的資料量遠超過正常時，程式會中斷連線 1 分鐘。難度遠低於比特幣的區塊工作，程式會直接拒絕。
*   **CPU 使用量上限**：1 個核心的 1% 到 100%。
*   **紀錄檔**：記下每次啟動、停止、連線變化、share 與錯誤，檔案會自動輪替。share 另外存在自己的檔案裡。
*   **English 與繁體中文**：可以跟隨系統語言，也可以自己選。
*   **精簡模式**、**開啟 App 時自動開始挖礦**、**登入電腦時自動開啟 App**，以及可關閉的**桌面通知**。
*   **安全設定**：頁面在 sandbox 中執行，採用嚴格的 Content Security Policy，沒有任何執行期相依套件。

## 📥 下載

到[最新的 release](https://github.com/harry18456/moonshot-miner/releases/latest) 下載你的系統對應的檔案：

| 系統 | 檔案 |
| :--- | :--- |
| Windows 10 / 11 | `.exe` 安裝檔 |
| macOS | `.dmg`（Apple silicon 用 `arm64`，Intel 用 `x64`） |
| Linux | `.AppImage` |

從 1.2.0 版開始，每個 release 都附有 `SHA256SUMS.txt`，可以用來核對下載的檔案。

這些檔案**沒有程式碼簽章**：這是沒有憑證的業餘專案。

*   **Windows**：SmartScreen 會警告發行者不明。請選**其他資訊**，再選**仍要執行**。
*   **macOS**：打開**系統設定 → 隱私權與安全性**，選**強制打開**；或是移除隔離標記：
    `xattr -dr com.apple.quarantine "/Applications/Moonshot Miner.app"`
*   **Linux**：先讓檔案可以執行（`chmod +x Moonshot-Miner-*.AppImage`）再執行它。如果無法啟動，請看 [AppImage 的 FUSE 說明](https://github.com/AppImage/AppImageKit/wiki/FUSE)。在 GNOME 上，系統匣圖示需要 *AppIndicator* 擴充套件。

這個 App 是在 Windows 上開發與使用的。macOS 與 Linux 版本只有自動化檢查會建置並啟動它們，所以非常歡迎回報這兩個平台的問題。

## 🚀 快速開始

1.  啟動 App。狀態視窗會出現在螢幕角落。
2.  點齒輪 ⚙️ 打開設定。
3.  輸入你的比特幣地址（例如 `162e2cFD2RRYHhvsb3bGthPzYefnXT83s9`）。`1`、`3`、`bc1q` 或 `bc1p` 開頭的地址都可以用。
4.  點**儲存並套用**。地址如果打錯，會在這一步被發現。
5.  點**開始挖礦**。

狀態會從「連線中」變成「挖礦中」，下方那一行會告訴你：照目前的速度，平均多久找到 1 個 share。

小提醒：

*   拖曳標題可以移動視窗。它會記住你放的位置。
*   ✕ 按鈕會把視窗隱藏到系統匣。**結束 Moonshot Miner** 在系統匣選單裡，也在設定面板的最下方。
*   App 已經在執行時再啟動一次，會把執行中那一份的視窗叫回來。

## ⚙️ 設定

| 設定 | 作用 | 預設值 |
| :--- | :--- | :--- |
| **你的比特幣地址** | 挖到區塊時，獎金會付到這裡。儲存時會檢查有沒有打錯。 | （空白） |
| **CPU 使用量** | 礦工最多可以用 1 個 CPU 核心的多少，1–100%。數字越大，挖得越快，也越耗電、越熱。 | 50% |
| **精簡模式** | 只顯示狀態、問題（如果有）與按鈕。 | 關閉 |
| **開啟 App 時自動開始挖礦** | 不用按按鈕就開始挖礦。 | 關閉 |
| **登入電腦時自動開啟 App** | 開機登入後自動啟動，並隱藏在系統匣。安裝版才有效。 | 關閉 |
| **礦池回覆 share 時通知我** | share 被接受或被拒絕時跳出桌面通知，同一種通知 30 秒內最多 1 則。可能挖到**區塊**時一定會通知。 | 開啟 |
| **語言** | 跟隨系統、English 或繁體中文。 | 跟隨系統 |

舊版的設定會自動轉換（原本的 *Intensity* 會變成 *CPU 使用量*）。

### 資料存放位置

| | Windows | macOS | Linux |
| :--- | :--- | :--- | :--- |
| 設定（`config.json`）、share 累計次數與視窗位置（`state.json`） | `%APPDATA%\MoonshotMiner\` | `~/Library/Application Support/MoonshotMiner/` | `~/.config/MoonshotMiner/` |
| 紀錄檔（`moonshot.log`、`shares.log`） | `%APPDATA%\MoonshotMiner\logs\` | `~/Library/Logs/MoonshotMiner/` | `~/.config/MoonshotMiner/logs/` |

設定面板與系統匣選單裡的**開啟紀錄資料夾**可以直接打開紀錄檔的位置。`moonshot.log` 記錄所有事件：一行一筆 JSON，最多 3 個檔案，每個 1 MB。`shares.log` 把關於 share 的那幾行再存一份，這樣長時間的連線問題不會把它們擠掉。App 寫進這兩個檔案的地址都只有頭尾幾個字元；礦池在訊息裡重複你的地址時，App 也會用同樣的方式縮短。

## 🎲 該期待什麼

這是 **CPU 挖礦**。以下的數字很誠實，也不太鼓舞人心：

*   **share** 是一個夠小的雜湊值，用來向礦池證明你的電腦真的在算。它不是區塊，也沒有任何獎金。程式會向礦池要求 share 難度 1；算力 250 kH/s 時，平均約 **4.8 小時**找到 1 個 share（2³² 次雜湊 ÷ 你的算力）。
*   **區塊**需要雜湊值符合全網難度，2026 年的全網難度超過 10¹⁴。同樣以 250 kH/s 計算，平均需要**數百億年**。

這些都是隨機過程的平均值，不是期限：下一次雜湊中獎的機率，和任何一次都一樣。講白了，大概跟**「連續中兩次樂透頭獎」**差不多。請把它當成一張彩券，享受握著彩券的樂趣。

**share 被接受**只代表挖礦運作正常。如果 App 顯示**可能挖到區塊了**，請到區塊瀏覽器查你的地址。

## 🐛 疑難排解

*   **一直停在「連線中」**：狀態下方那一行會說明原因，以及什麼時候會再試。請檢查網路；防火牆必須允許連出到 TCP 埠 3333。
*   **「礦池沒有接受你的地址」**：App 會自己再試：先等 1、5、15 分鐘，之後每 30 分鐘一次。礦池有時會暫時拒絕正確的地址；ckpool 在它自己的比特幣節點沒有回應時就會這樣。如果一直持續，請到設定裡檢查地址：礦池只接受比特幣主網的地址。
*   **先出現「已拒絕…工作」，接著是「正在等可以挖的工作。」**：礦池（或在網路路徑上冒充礦池的人）一直送來礦工不會去算的工作，例如會把獎金付到別的地址的工作。這段時間不會挖礦；一收到正常的工作，挖礦就會自己繼續。如果一直這樣，請換一個網路試試：代理伺服器或公用 Wi-Fi 都可能是原因。細節在紀錄檔裡。
*   **「礦工連續意外停止」**：App 會等 30 分鐘再試一次。原因在紀錄檔裡。
*   **一直沒有 share**：請看[該期待什麼](#-該期待什麼)。好幾個小時沒有 share 是正常的。礦池對每條新連線先用難度 10000，登入後很快就會降到 1。
*   **share 被拒絕**：偶爾被拒絕是正常的，例如 share 還在路上時，礦池剛好換了新工作。視窗會用 App 自己的話說明原因；礦池的原話在紀錄檔裡。
*   **看不到系統匣圖示（Linux）**：再啟動一次 App 就能把視窗叫回來。**結束 Moonshot Miner** 在設定面板的最下方。另請參考[下載](#-下載)一節的 GNOME 說明。
*   **視窗不在角落，或不在最上層（使用 Wayland 的 Linux）**：在 Wayland 下，App 不能自己決定視窗位置，也不能讓視窗保持在最上層。用 `--ozone-platform=x11` 啟動 App 就可以。
*   **沒有通知（macOS）**：這個版本沒有用開發者憑證簽章，macOS 可能不會顯示它的通知。
*   **其他問題**：打開紀錄資料夾，看 `moonshot.log` 的最後幾行。[回報問題](https://github.com/harry18456/moonshot-miner/issues)時請附上這幾行。

## 🛠 從原始碼建置

需要 [Node.js](https://nodejs.org/) 22.12 或更新的版本。

```bash
git clone https://github.com/harry18456/moonshot-miner.git
cd moonshot-miner
npm ci

npm start              # 執行 App（使用自己的資料夾 MoonshotMiner-dev）
npm test               # 單元與整合測試
npm run test:e2e       # 用真的 App 連到假礦池（會開啟視窗）
npm run dist           # 建置目前這個系統的安裝檔，輸出到 dist/
```

在 Windows 上，`npm run dist` 會解壓縮含有符號連結的建置工具。如果它停在 `Cannot create symbolic link`，請在 Windows 設定中開啟「開發人員模式」。另一個做法是執行 `build_helper.bat`：它會用系統管理員權限執行整個建置。通常只需要執行一次，因為解壓縮後的工具會留在快取裡。

每個系統的安裝檔請在該系統上建置。推送版本 tag 時，GitHub Actions 會在 Windows、macOS 與 Linux 上建置 release。

給貢獻者的更多說明：[CONTRIBUTING.md](CONTRIBUTING.md)。程式碼的組織方式：[CLAUDE.md](CLAUDE.md)。版本變更：[CHANGELOG.md](CHANGELOG.md)。回報安全性問題：[SECURITY.md](SECURITY.md)。

## 📄 授權

[MIT](LICENSE)

---
*Built with ❤️ by Antigravity & User (Vibe Coding)*
