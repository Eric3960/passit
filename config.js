/* 隨手傳 PassIt — TURN 中繼設定
 * 直連（P2P）失敗時需要 TURN 中繼伺服器轉送流量。免費、免註冊的公共 TURN 在 2026/12 實測皆已失效，
 * 因此預設不啟用。要啟用時擇一填入：
 *  1. Metered Open Relay（免費每月 20 GB）：到 https://www.metered.ca/tools/openrelay/ 註冊，
 *     填入 meteredDomain（例如 "yourapp.metered.live"）與 meteredApiKey。
 *  2. 自架 coturn 或其他服務：在 turn 陣列填入 { urls, username, credential }。
 */
window.PASSIT_CONFIG = {
  meteredDomain: "",
  meteredApiKey: "",
  turn: [],
};
