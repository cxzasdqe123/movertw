# 車行 LINE 自動派車與客服通知系統｜AI 交接與部署設定手冊（BYOK 白牌架構）

> **致車行營運者與技術協作助手**：
> 本專案採用 **BYOK（Bring Your Own Key）獨立憑證架構**，各車行使用自有之 LINE 官方帳號、Google 試算表、Gemini API、Google Maps API 與 Netlify 帳號，資料與金鑰完全隔離，無額外綁定第三方 SaaS 平台費用。
>
> **⚠️ 費用與配額重要聲明（正式營運前請務必核對）**：
> - 各外部服務並非無條件永久免費；實際是否產生費用取決於貴公司選用之官方方案與每月用量：
>   - **LINE 官方帳號（Messaging API）**：主動推播（`push` 派車通知、群組通知、每日提醒）會計入官方帳號每月免費／付費訊息則數配額（`reply` 回覆則不計入主動推播額度）。請依每月訂單量確認 LINE 官方帳號資費方案。
>   - **Google Gemini API**：依 Google AI Studio 專案是否綁定計費（Free tier vs Pay-as-you-go）有不同 RPM／RPD 速率上限與 Token 計費標準，亦請留意免費層之資料使用政策。
>   - **Google Cloud（Places API New & Routes API）**：車資試算需啟用 Google Cloud Billing，並依每月呼叫量與官方抵免額計費。
>   - **Google Apps Script／Google 試算表**：受 Google 帳號每日 UrlFetch／Script 執行時間與同時連線限制，適合中小型車隊日常調度；高併發大型車隊建議升級專用資料庫。
>   - **Netlify（Functions & Scheduled Functions）**：依 Netlify 帳號方案計算 Functions 呼叫次數與建置額度，排程函式僅在已發佈之 Production 部署生效。

## 5 步驟部署與設定指南

1. **建立 Google 試算表資料庫**：
   - 新建專用 Google 試算表（請維持私人權限，切勿公開共用試算表檔案本身）。
   - 點選「擴充功能」>「Apps Script」，貼入 `google-apps-script/SheetBridge.gs` 並存檔。
   - 於左側「專案設定」>「指令碼屬性」新增 `BRIDGE_SECRET`（請使用高強度隨機字串）。
   - 點選右上角「部署」>「新增部署作業」> 類型選「網頁應用程式」（執行身分：**我**；誰可以存取：**所有人**），複製產生的 `/exec` 網址作為 `SHEET_BRIDGE_URL`。
2. **設定 Netlify 環境變數**：
   - 依據 `.env.example` 於 Netlify 後台（Scope 至少勾選 Functions、Context 至少包含 Production）設定：`LINE_CHANNEL_ACCESS_TOKEN`、`LINE_CHANNEL_SECRET`、`GEMINI_API_KEY`、`SHEET_BRIDGE_URL`、`SHEET_BRIDGE_SECRET`（須與 `BRIDGE_SECRET` 一致）、既有 `GOOGLE_MAPS_API_KEY`，以及選填品牌參數。
3. **確認目標儲存庫與部署 Netlify**：
   - 核對目標 GitHub Repo 與 Netlify Site／網域無誤後，推送程式碼並觸發 Production Deploy。
4. **綁定 LINE Webhook**：
   - 於 LINE Developers Console > Messaging API > Webhook URL 填入 `https://<核對後正式網域>/api/line/webhook`，開啟 **Use webhook**（建議同時開啟 **Webhook redelivery** 以配合系統之 `webhookEventId` 去重與失敗重試機制），並關閉官方帳號自動回應訊息以免干擾客服機器人。
5. **配對內部調度群組**：
   - 將官方帳號機器人邀請至內部調度群組，於群組輸入 `/id` 取得群組 ID，填入 Netlify 環境變數 `LINE_DISPATCH_GROUP_ID` 後重新部署 Production 即完成啟用。
