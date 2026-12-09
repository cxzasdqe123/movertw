# AGENTS.md

## LINE 派車 V1 本機交接（2026-12-08）

- 新增 `netlify/functions/line-webhook.mjs`、`daily-reminder.mjs`、`google-apps-script/SheetBridge.gs`、`.env.example`、`SKILL_DELIVERY.md` 與 `tests/line-dispatch.test.mjs`。
- 原始貼文的 Markdown 網址、`\vert{}` 運算子與黏行註解已還原為可執行程式；原有三個 Google／報價函式保持不變。
- `/api/line/webhook` 同時加入 Netlify rewrite 與本機伺服器；`daily-reminder` 只在 Netlify 設定排程，不新增可對外手動觸發的 HTTP 路由。本機伺服器不會自動執行排程。
- 排程 `0 13 * * *` 為台北每日 21:00，需 production deploy 後在 Netlify 驗證實際執行。
- Apps Script 指令碼屬性設定 `BRIDGE_SECRET`，必須與 Netlify 的 `SHEET_BRIDGE_SECRET` 相同；未設定或不符時拒絕存取試算表。
- Netlify Functions／Production 環境需要：`LINE_CHANNEL_ACCESS_TOKEN`、`LINE_CHANNEL_SECRET`、`LINE_DISPATCH_GROUP_ID`、`GEMINI_API_KEY`、`SHEET_BRIDGE_URL`、`SHEET_BRIDGE_SECRET`。原有 `GOOGLE_MAPS_API_KEY` 必須保留。
- 選填品牌環境變數：`BRAND_NAME`、`BRAND_PRIMARY_COLOR`、`BRAND_ACCENT_COLOR`、`PAYMENT_NOTE`。在 `.env` 中色碼需加引號，避免被當作註解。
- 本機：`node --test tests/*.test.mjs`；`node --check netlify/functions/line-webhook.mjs`；`node --check netlify/functions/daily-reminder.mjs`。
- 若使用 `.env`，Node 24 可用 `node --env-file=.env scripts/dev-server.mjs` 啟動；伺服器預設不會自行載入 `.env`。不要將真實憑證寫入範例檔。
- 測試使用模擬 fetch，不向 LINE、Gemini 或 Sheets 發送資料。此執行環境先前本機 loopback HTTP 連線遭 `EACCES` 阻擋，尚未完成真實 HTTP 端到端與 Netlify 打包驗證。

### 正式營運阻礙修正紀錄（2026-12-08 接手補強）

- **派車狀態與客人推播兩階段分離**：確認派車時先透過 `assignDriverForOrder` 寫入司機資料並標記 `已指派待通知(...)`（若無綁定 LINE 則標記 `已指派未綁LINE(...)`），待 LINE `push` 實際成功後才透過 `recordDispatchNotifyResult` 寫入 `已發送通知(...)`／`已改派通知(...)`；推播失敗則標記 `已指派通知失敗(...)`／`已改派通知失敗(...)`。`getPendingTomorrowOrders` 與 `daily-reminder.mjs` 會一併追蹤「待派車」與「已派車但未完成客人通知」的明日訂單。
- **Webhook 持久化去重、重複點擊防護與失敗回報**：`SheetBridge.gs` 新增 `WebhookEvents` 工作表與 `claimWebhookEvent`／`completeWebhookEvent`／`failWebhookEvent`；對帶有 `webhookEventId` 的事件進行持久化去重，失敗事件寫入錯誤紀錄並回覆 HTTP 500 供 LINE Webhook Redelivery 重試（重送時若 `replyToken` 失效可安全退回 `push`）；同司機重複點擊確認按鈕時會攔截 `alreadyNotified`／`inProgress`，不會重複推播給客人。
- **Sheets 並發鎖與精確查找防歧義**：寫入操作均包覆 `LockService.getScriptLock()` 並按當日最大流水號產生單號；行程指紋納入完整日期時分、服務類型、起點、終點與姓名，避免同日不同班次被合併；單號查找採精確優先（指定單號不存在時不退回模糊匹配），客戶與無單號訂單查找移除 substring `.includes` 比對，一般稱呼（如「王先生」未附電話）或多筆同名／同電話／同日多單均回報 `ambiguous` 請人工確認，防止綁錯人或派錯單。
- **AI 輸出與 Postback 驗證、LINE 字數限制與提醒分批**：實測新專案呼叫舊 `gemini-2.5-flash` 已回 HTTP 404，已將預設模型升級為 Free Tier 實測可用且每日 500 則免費額度的 `gemini-3.5-flash-lite`（亦支援以 `GEMINI_MODEL` 覆寫）；對 Gemini 回傳 JSON 實作欄位型別、日期格式、台灣電話、車牌與單號正規化驗證；嚴格限制 LINE Buttons Template（含 `title` 時 `title <= 40`、`text <= 60`、`label <= 20`、`postback.data <= 300`）並附上完整核對文字訊息；`daily-reminder.mjs` 支援單則 4400 字元分段與每次最多 5 則訊息分批推播。
- **試算表防公式注入與型別正規化**：`toSafeSheetCell` 對電話、車牌、時間、單號及任何以 `=`, `+`, `-`, `@` 或控制字元開頭的字串強制轉純文字前綴 `'`；讀取時自動處理 Google Sheets `Date` 物件與被吃掉前導 `0` 的台灣手機號碼。
- **外發文案門牌遮罩與人工核對提醒**：`maskRouteForExternalDispatch` 自動隱藏巷、弄、號、樓、室等門牌細節並明確標示為「外發詢車摘要（外發前仍請人工核對）」，不再宣稱完整匿名；給確認接單司機的任務卡與內部試算表仍保留完整地址。
- **交付手冊成本聲明修正**：`SKILL_DELIVERY.md` 已補充 LINE Push 則數、Gemini API、Google Maps Billing、Apps Script 與 Netlify 各服務之配額與計費核實說明，移除未經核實的無月費／一鍵保證字眼。


## 文件分工

- `README.md` 是給一般人看的，尤其是非工程背景的 Chris。保持簡短、白話、少放程式碼與 API 細節。
- `AGENTS.md` 是給 Jay、Codex、AI agent 或工程協作者看的。技術決策、安全規則、local 測試方式、不要踩的坑都寫在這裡。
- 如果要新增複雜技術說明，優先放在 `AGENTS.md`，不要把 README 變成工程文件。

## 專案定位

這是一個「租賃車／機場接送車資試算網站」。目前重點是可靠完成：

1. 使用者輸入地點。
2. 後端搜尋 Google 候選地點。
3. 使用者選定候選地點。
4. 後端用 Google Routes API 算開車距離。
5. 後端計算車資並回傳前端顯示。

這不是後台系統，也不是大型框架專案。請保持簡單。

## 目前架構

```text
google.html
  靜態前端。只呼叫本站 API，不直接呼叫 Google。

netlify/functions/places-search.mjs
  POST /api/places/search
  後端讀 GOOGLE_MAPS_API_KEY，呼叫 Google Places API。

netlify/functions/quote.mjs
  POST /api/quote
  後端讀 GOOGLE_MAPS_API_KEY，呼叫 Google Routes API，並計算車資。

netlify.toml
  將 /api/places/search 和 /api/quote rewrite 到 Netlify Functions。

scripts/dev-server.mjs
  本機模擬 Netlify Functions，用來 local 測試。
```

## 最重要的安全規則

- Google API key 絕對不能出現在 `index.html`、`google.html` 或任何前端 JS。
- Google API key 絕對不能 commit 到 GitHub。
- 前端不要使用 `maps.googleapis.com/maps/api/js?...key=...`。
- 前端不要要求使用者輸入 Google key。
- 前端不要把 Google key 放進 `localStorage` 或 `sessionStorage`。
- Google key 只能從後端讀取：`process.env.GOOGLE_MAPS_API_KEY`。
- 如果要新增 webhook、Sheet token、訂單 token，也同樣只能放後端 env。

如果你在瀏覽器 F12 的 Source、Network、Console、Storage 看到 `AIza...`，就是錯的。

## 不需要 Express

目前不需要另外寫 Express server。Netlify Functions 已經是本專案的小後端。

只有在未來需要長連線、複雜 session、資料庫常駐連線、排程或更完整 API gateway 時，才考慮搬到 Express / FastAPI / Cloud Run。

## 地點搜尋規則

- 使用者輸入地點後，必須顯示候選地點讓使用者選。
- 不要自動相信第一筆結果。
- 候選結果至少要包含：
  - `place_id`
  - `name`
  - `address`
  - `lat`
  - `lng`
- 前端送 `/api/quote` 時必須送已選候選地點，不要只送純文字地址。

目前 `places-search.mjs` 使用 Places API (New) Text Search：
`https://places.googleapis.com/v1/places:searchText`。
Google Cloud 與 key restrictions 必須允許 Places API (New) 和 Routes API。
搜尋僅請求 ID、名稱、地址及座標，不請求評價等 Enterprise 欄位。

`index.html` 的送機、接機、商務與臨時接送均呼叫 `/api/quote`。
桃園機場起訖點固定使用 `33758桃園市大園區三石里航站南路9號`，顯示地址不變；依使用者確認，路線使用此地址的「臺灣桃園國際機場」Place ID `ChIJ1RXSYsCfQjQRCbG1qZC2o3A`，不可重新以地址解析到 3 號停車場，也不可使用機場中心裸座標。
桃園國際機場送機與接機依 `netlify/functions/tpe-area-fares.mjs` 的行政區價目表固定計價；其他機場及市區／臨時接送沿用里程計價。商務與臨時接送不套機場加購。
Google Maps 比較連結保留相同 Place ID／機場地址，使用汽車、立即出發。
路況、出發時間和使用者路線偏好仍可能使 Google Maps 顯示不同路線。

## 距離與報價規則

- 正式報價使用 Google Routes API 的開車距離。
- Routes API 的起點與機場優先使用 Google Place ID，避免裸經緯度被吸附到跑道、塔台或錯誤道路。
- 路線偏好使用 `TRAFFIC_AWARE_OPTIMAL`，讓結果更接近 Google Maps 「立即出發」的最佳路線。
- 不要用 Haversine 直線距離假裝正式報價。
- Google Routes 失敗時，應回傳錯誤或顯示需人工確認。
- 前端送來的價格不可信，後端必須重新計算。

目前基本價格邏輯：

- 桃園國際機場 (TPE) 送機／接機：依乘客所在行政區，查詢 `tpe-area-fares.mjs` 的固定區域價；接機與送機分開取價。
- 舒適四人座、尊榮進口車使用價目表「5人座」欄；七人座商旅、七人座尊爵使用「9人座商務」欄。
- 車型升級與舉牌、兒童座椅費用依下方加價表加總。
- 其他機場、市區單程與臨時接送沿用 `max(round(distance_km * 20), 800)`；使用 Google Routes API 原始公尺數計價，四捨五入至整元。
- 路線距離仍使用 Google Routes API 顯示，桃園機場固定價不以里程重新換算。
- 地址未對應到價目表時不可估價或使用舊公式替代，回覆請洽客服確認。

車型加價：

```text
comfort_4: +0
luxury_import: +500
business_7: +300
premium_7: +2000
```

加購：

```text
sign: +200
childSeat: +300
```

## 前端原則

- 保留目前深色、高級感、金色點綴的風格。
- 不要為了小改動重寫成 React/Vue。
- 不要把 UI 改成 landing page。第一屏就是可用試算工具。
- 地點搜尋後要讓使用者看得到候選名稱和地址。
- 中文輸入法 composition 期間不要干擾 input。

## Local 驗證

啟動：

```bash
GOOGLE_MAPS_API_KEY='<server-key>' node scripts/dev-server.mjs
```

開啟：

```text
http://127.0.0.1:8080/google.html
```

不要用 `file://` 開。

快速 API 測試：

```bash
curl -L -X POST http://127.0.0.1:8080/api/places/search \
  -H 'content-type: application/json' \
  --data '{"query":"台北101"}'
```

## Netlify 設定

Environment variable：

```text
GOOGLE_MAPS_API_KEY=<server-key>
```

必要條件：

- Context 至少填 Production。
- Scope 至少包含 Functions。
- 修改 env 後要重新 deploy。

Google Cloud key 設定：

```text
Application restrictions: None
API restrictions:
  - Places API (New)
  - Routes API
Billing: enabled
```

## 上線後驗證

檢查 key 是否外露：

```bash
curl -L https://flourishing-narwhal-f3b2fe.netlify.app/google.html
```

不應該看到：

```text
AIza
GOOGLE_MAPS_API_KEY
apiKeyInput
google-maps-browser-key
maps.googleapis.com/maps/api/js
key=
```

功能測試：

```bash
curl -L -X POST https://flourishing-narwhal-f3b2fe.netlify.app/api/places/search \
  -H 'content-type: application/json' \
  --data '{"query":"台北101"}'
```

應回傳 `candidates`。

## 不要做的事

- 不要把 Google key 寫回前端。
- 不要在前端計算最終正式價格。
- 不要自動選第一個搜尋結果。
- 不要在 Google Routes 失敗時用直線距離充數。
- 不要加入大型框架或複雜後端，除非需求真的擴大。
- 不要刪掉現有機場接送、車型加價、加購邏輯，除非需求明確要求。


