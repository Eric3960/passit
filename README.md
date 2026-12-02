# 隨手傳 PassIt

不用帳號、不用安裝的瀏覽器傳檔工具。電腦打開網頁會顯示 QR code，手機掃一下就能把檔案、文字或網址直接傳過去。手機用行動網路、電腦用學校網路，也就是兩邊不在同一個網路時也能傳。

**網址：** https://eric3960.github.io/passit/

## 為什麼做這個

- LINE Keep 在 2024/7/31 停止服務，少了一個「手機傳到電腦」的常用方法。
- LocalSend 這類工具要求兩邊在同一個 Wi-Fi，而且路由器要關閉 AP 隔離。學校和公共 Wi-Fi 常常做不到這兩點。
- PairDrop、Snapdrop 要跨網路傳檔得靠公共 TURN 中繼伺服器，而公共中繼伺服器經常停擺（見 PairDrop issue #71）。

## 功能

- 用 QR code 或 6 碼代碼配對
- 透過 WebRTC DataChannel 點對點傳輸，連線有 DTLS 加密，檔案不經過任何伺服器
- 可傳多個檔案、拖曳上傳、傳文字或網址，收到的圖片會直接預覽
- **連線診斷面板**：顯示連線走哪條路（區網直連、NAT 穿越 P2P 或 TURN 中繼）、傳輸協定、RTT、即時速度曲線
- 一鍵傳送測試檔，可匯出 CSV 實驗紀錄
- 「強制中繼」實驗模式（需先設定 TURN）
- **可安裝（PWA）**：不裝也能用；想要的話可以「安裝 App」或加到主畫面。Android 裝好後會出現在系統的「分享」選單，在相簿選照片 → 分享 → 隨手傳，連線後自動送出
- **傳送緩衝自動調整**：依頻寬延遲乘積（BDP ≈ 頻寬 × 最小 RTT）設定緩衝上限，範圍 256 KB～4 MB；網址加 `?buf=fixed` 可切回固定 4 MB 做對照實驗

## 架構

| 層 | 用什麼 |
|---|---|
| 前端 | 純 HTML/CSS/JS，GitHub Pages 靜態託管 |
| 信令 | PeerJS 公共雲端伺服器（0.peerjs.com，WebSocket） |
| NAT 穿越 | Google STUN |
| 中繼 | 可在 `config.js` 設定 TURN（Metered Open Relay 或自架 coturn） |

## TURN 中繼設定

2026/12/1 實測時，不需註冊的公共 TURN 伺服器（PeerJS 內建的 eu-0/us-0、OpenRelay 的固定帳密、freestun.net）都連不上，所以預設不啟用中繼。要啟用的話，請照 `config.js` 裡的說明填入 Metered 的網域和 API 金鑰。

## 開源套件

- [PeerJS](https://github.com/peers/peerjs)（MIT）
- [Chart.js](https://github.com/chartjs/Chart.js)（MIT）
- [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator)（MIT）

授權條款放在 `vendor/` 資料夾（qrcode-generator 的 MIT 授權寫在 `qrcode.js` 檔頭）。

---

網際網路應用研究 期末專題
