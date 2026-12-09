import crypto from 'node:crypto';

const LINE_API_BASE = 'https://api.line.me/v2/bot';
const ALLOWED_SERVICE_TYPES = new Set(['送機', '接機', '商務接送', '臨時預約', '機場接送']);
const ALLOWED_GROUP_INTENTS = new Set(['assign_driver', 'create_order', 'ignore']);

function getBrandConfig() {
  return {
    brandName: process.env.BRAND_NAME || '車旅所',
    primaryColor: process.env.BRAND_PRIMARY_COLOR || '#0F291E',
    accentColor: process.env.BRAND_ACCENT_COLOR || '#D4AF37',
    paymentNote: process.env.PAYMENT_NOTE || '車資已由車旅所統一收款，司機現場不收現',
  };
}

function truncateChars(value, maxChars) {
  const chars = Array.from(String(value || ''));
  if (chars.length <= maxChars) return chars.join('');
  return chars.slice(0, Math.max(0, maxChars - 1)).join('') + '…';
}

function cleanText(value, maxChars = 200) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const cleaned = String(value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return truncateChars(cleaned, maxChars);
}

function normalizeTaiwanPhone(value) {
  const raw = cleanText(value, 40);
  if (!raw) return '';
  const compact = raw.replace(/[\s\-()]/g, '');
  let normalized = compact;
  if (/^\+?8869\d{8}$/.test(compact)) {
    normalized = '0' + compact.replace(/^\+?886/, '');
  }
  if (/^09\d{8}$/.test(normalized)) return normalized;
  if (/^0[2-8]\d{7,8}$/.test(normalized)) return normalized;
  if (/^\+\d{8,15}$/.test(normalized)) return normalized;
  return '';
}

function normalizePickupTime(value) {
  const raw = cleanText(value, 40);
  if (!raw) return '';
  const normalized = raw
    .replace(/[年月]/g, '/')
    .replace(/日/g, '')
    .replace(/-/g, '/')
    .replace(/\s+/g, ' ')
    .trim();
  const match = normalized.match(
    /^(\d{4})\/(0?[1-9]|1[0-2])\/(0?[1-9]|[12]\d|3[01])(?:\s+([01]?\d|2[0-3]):([0-5]\d))?$/
  );
  if (!match) return '';
  const yyyy = match[1];
  const mm = match[2].padStart(2, '0');
  const dd = match[3].padStart(2, '0');
  if (match[4] !== undefined && match[5] !== undefined) {
    return `${yyyy}/${mm}/${dd} ${match[4].padStart(2, '0')}:${match[5]}`;
  }
  return `${yyyy}/${mm}/${dd}`;
}

function normalizeServiceType(value) {
  const s = cleanText(value, 20);
  return ALLOWED_SERVICE_TYPES.has(s) ? s : '';
}

function normalizePrice(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return String(Math.round(value));
  }
  const raw = cleanText(value, 30);
  if (!raw) return '';
  const stripped = raw.replace(/^(NT\$|\$|新台幣|台幣)\s*/i, '').replace(/,/g, '').trim();
  if (/^\d{1,7}$/.test(stripped)) return stripped;
  return '';
}

function normalizeDriverPlate(value) {
  const raw = cleanText(value, 20).toUpperCase().replace(/\s+/g, '');
  if (!raw) return '';
  if (/^[A-Z0-9]{2,5}-[A-Z0-9]{2,5}$/.test(raw) || /^[A-Z0-9]{4,8}$/.test(raw)) {
    return raw;
  }
  return '';
}

function normalizeOrderId(value) {
  const raw = cleanText(value, 40).replace(/^#/, '').trim().toUpperCase();
  if (!raw) return '';
  if (/^[A-Z0-9][A-Z0-9_-]{1,35}$/.test(raw)) return raw;
  return '';
}

function normalizeUserAiResult(parsed) {
  const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  return {
    customerName: cleanText(obj.customerName, 40),
    customerPhone: normalizeTaiwanPhone(obj.customerPhone),
    hasTripRequest: obj.hasTripRequest === true,
    serviceType: normalizeServiceType(obj.serviceType),
    pickupTime: normalizePickupTime(obj.pickupTime),
    route: cleanText(obj.route, 160),
    paxCar: cleanText(obj.paxCar, 60),
    price: normalizePrice(obj.price),
  };
}

function normalizeGroupAiResult(parsed) {
  const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  const rawIntent = cleanText(obj.intent, 30);
  return {
    intent: ALLOWED_GROUP_INTENTS.has(rawIntent) ? rawIntent : 'ignore',
    orderId: normalizeOrderId(obj.orderId),
    serviceType: normalizeServiceType(obj.serviceType),
    pickupTime: normalizePickupTime(obj.pickupTime),
    route: cleanText(obj.route, 160),
    paxCar: cleanText(obj.paxCar, 60),
    price: normalizePrice(obj.price),
    customerName: cleanText(obj.customerName, 40),
    customerPhone: normalizeTaiwanPhone(obj.customerPhone),
    driverName: cleanText(obj.driverName, 30),
    driverPlate: normalizeDriverPlate(obj.driverPlate),
    driverPhone: normalizeTaiwanPhone(obj.driverPhone),
  };
}

function verifyLineSignature(rawBody, signature, channelSecret) {
  if (!channelSecret || typeof signature !== 'string') return false;
  const hash = crypto.createHmac('sha256', channelSecret).update(rawBody).digest('base64');
  const expected = Buffer.from(hash);
  const received = Buffer.from(signature);
  return expected.length === received.length && crypto.timingSafeEqual(expected, received);
}

async function callSheetBridge(action, data = {}) {
  const url = process.env.SHEET_BRIDGE_URL;
  const secret = process.env.SHEET_BRIDGE_SECRET;
  if (!url || !secret) throw new Error('Missing Sheet bridge configuration');
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret, action, data }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error('Sheet bridge HTTP failure');
  const result = await res.json();
  if (!result.ok) throw new Error('Sheet bridge rejected request');
  return result;
}

async function callLineApi(path, body) {
  const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!token) throw new Error('Missing LINE_CHANNEL_ACCESS_TOKEN');
  const res = await fetch(`${LINE_API_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error('LINE API request failed');
  return res;
}

async function replyOrFallbackOnRedelivery(event, messages, fallbackToId = '') {
  const isRedelivery = Boolean(event?.deliveryContext?.isRedelivery);
  try {
    await callLineApi('/message/reply', {
      replyToken: event.replyToken,
      messages,
    });
  } catch (err) {
    if (isRedelivery && fallbackToId) {
      await callLineApi('/message/push', {
        to: fallbackToId,
        messages,
      });
      return;
    }
    throw err;
  }
}

async function getLineUserProfile(userId) {
  const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  try {
    const res = await fetch(`${LINE_API_BASE}/profile/${userId}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return { displayName: '' };
    const data = await res.json();
    return { displayName: cleanText(data?.displayName, 60) };
  } catch {
    return { displayName: '' };
  }
}

async function callGeminiJSON(promptText) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('Missing GEMINI_API_KEY');
  const model = (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${apiKey}`;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: promptText }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.1,
      },
    }),
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) throw new Error('Gemini API request failed');
  const data = await res.json();
  const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
  return JSON.parse(raw);
}

export function buildTripFingerprint({ serviceType, pickupTime, route, customerName }) {
  const dateTimePart = String(pickupTime || '')
    .replace(/[^0-9]/g, '')
    .slice(0, 12);
  const parts = String(route || '')
    .split(/\s*(?:→|->|=>|到|至)\s*/)
    .map((s) => s.replace(/\s+/g, '').trim())
    .filter(Boolean);
  const originPart = truncateChars(parts[0] || '', 12);
  const destPart = truncateChars(parts[1] || '', 12);
  const servicePart = cleanText(serviceType, 10);
  const namePart = cleanText(customerName, 20);
  return [dateTimePart, servicePart, originPart, destPart, namePart].join('_');
}

export function maskRouteForExternalDispatch(route) {
  const raw = cleanText(route, 160);
  if (!raw) return '待確認路線';

  const maskEndpoint = (segment) => {
    const trimmed = segment.trim();
    if (!trimmed) return '';
    // 隱藏巷、弄、號、樓、室等精確門牌細節，保留縣市行政區與路段或公共地標
    const detailPattern =
      /(?:\d+\s*巷|\d+\s*弄|\d+(?:之\d+|-\d+)?\s*號)(?:.*)?$/;
    if (detailPattern.test(trimmed)) {
      const prefix = trimmed.replace(detailPattern, '').trim();
      return prefix ? `${prefix}（門牌派車後提供）` : '指定地址（門牌派車後提供）';
    }
    const floorOnlyPattern = /(?:\d+|[一二三四五六七八九十]+)\s*(?:樓|F|室)(?:.*)?$/i;
    if (floorOnlyPattern.test(trimmed)) {
      const prefix = trimmed.replace(floorOnlyPattern, '').trim();
      return prefix ? `${prefix}（樓層派車後提供）` : '指定地址（樓層派車後提供）';
    }
    return trimmed;
  };

  const parts = raw.split(/\s*(?:→|->|=>)\s*/);
  if (parts.length >= 2) {
    return parts.map(maskEndpoint).join(' → ');
  }
  return maskEndpoint(raw);
}

function buildExternalDispatchText(order) {
  const maskedRoute = maskRouteForExternalDispatch(order.route);
  return [
    `[${order.serviceType || '機場接送'}] 單號 #${order.orderId}`,
    `◉ 日期：${order.pickupTime}`,
    `◉ 接送區段：${maskedRoute}`,
    `◉ 乘客車型：${order.paxCar || '依預約安排'}`,
    `◉ 價格：${order.price || '依報價'}`,
  ].join('\n');
}

function buildDriverTaskText(order, paymentNote) {
  return [
    `【司機任務通知｜單號 #${order.orderId}】`,
    `◉ 服務類型：${order.serviceType || '機場接送'}`,
    `◉ 用車時間：${order.pickupTime}`,
    `◉ 接送路線：${order.route}`,
    `◉ 乘客資訊：${order.customerName}（${order.customerPhone || '未留電話'}）`,
    `◉ 人數車型：${order.paxCar || '依預約安排'}`,
    `◉ 收款備註：${paymentNote}`,
  ].join('\n');
}

function buildCustomerFlexMessage(order, isReassign) {
  const { brandName, primaryColor, accentColor, paymentNote } = getBrandConfig();
  const headerTitle = isReassign
    ? `${brandName}｜司機異動更新通知`
    : `${brandName}｜尊榮派車通知`;
  const subNotice = isReassign
    ? '原派車輛已為您調整，請以此最新司機資訊為準：'
    : '您預約的接送服務已安排妥當，專屬司機資訊如下：';

  return {
    type: 'flex',
    altText: truncateChars(`${headerTitle}（${order.pickupTime}）`, 400),
    contents: {
      type: 'bubble',
      size: 'mega',
      header: {
        type: 'box',
        layout: 'vertical',
        backgroundColor: primaryColor,
        paddingAll: '18px',
        contents: [
          {
            type: 'text',
            text: truncateChars(brandName, 40),
            color: accentColor,
            size: 'xs',
            weight: 'bold',
          },
          {
            type: 'text',
            text: isReassign ? '司機異動更新通知' : '尊榮派車通知',
            color: '#FFFFFF',
            size: 'lg',
            weight: 'bold',
            margin: 'xs',
          },
        ],
      },
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'md',
        paddingAll: '18px',
        contents: [
          {
            type: 'text',
            text: `${order.customerName || '貴賓'} 您好，${subNotice}`,
            wrap: true,
            size: 'sm',
            color: '#333333',
          },
          { type: 'separator', color: '#E5E7EB' },
          {
            type: 'box',
            layout: 'vertical',
            spacing: 'sm',
            contents: [
              {
                type: 'text',
                text: `[${order.serviceType || '機場接送'}]`,
                size: 'sm',
                weight: 'bold',
                color: primaryColor,
              },
              {
                type: 'text',
                text: `◉ 日期時間：${order.pickupTime}`,
                wrap: true,
                size: 'sm',
                color: '#1F2937',
              },
              {
                type: 'text',
                text: `◉ 接送地址：${order.route}`,
                wrap: true,
                size: 'sm',
                color: '#1F2937',
              },
              {
                type: 'text',
                text: `◉ 人數車型：${order.paxCar || '依預約安排'}`,
                wrap: true,
                size: 'sm',
                color: '#1F2937',
              },
              {
                type: 'text',
                text: `◉ 服務車資：NT$ ${order.price || '-'}（${paymentNote}）`,
                wrap: true,
                size: 'xs',
                color: '#6B7280',
              },
            ],
          },
          {
            type: 'box',
            layout: 'vertical',
            backgroundColor: '#F8FAFC',
            borderColor: accentColor,
            borderWidth: '1px',
            cornerRadius: '8px',
            paddingAll: '14px',
            spacing: 'xs',
            contents: [
              {
                type: 'text',
                text: '專屬服務司機',
                size: 'xs',
                weight: 'bold',
                color: primaryColor,
              },
              {
                type: 'text',
                text: `司機姓名：${order.driverName}`,
                size: 'md',
                weight: 'bold',
                color: '#111827',
              },
              {
                type: 'text',
                text: `車牌號碼：${order.driverPlate}`,
                size: 'md',
                weight: 'bold',
                color: primaryColor,
              },
              {
                type: 'text',
                text: `聯絡電話：${order.driverPhone}`,
                size: 'sm',
                color: '#374151',
              },
            ],
          },
          {
            type: 'text',
            text: '司機將於出發前 15 分鐘抵達上車地點等候，祝您旅途順心。',
            wrap: true,
            size: 'xs',
            color: '#6B7280',
          },
        ],
      },
    },
  };
}

function isCustomerAlreadyNotified(status) {
  const s = String(status || '').trim();
  return (
    s.startsWith('已發送') ||
    s.startsWith('已改派通知(') ||
    s.startsWith('已改派更新(')
  );
}

// 處理客人端私訊（自動綁定與建檔）
async function handleUserEvent(event) {
  const { brandName } = getBrandConfig();
  const userId = cleanText(event.source?.userId, 80);
  if (!userId) return;

  if (event.type === 'follow') {
    const profile = await getLineUserProfile(userId);
    await callSheetBridge('upsertCustomer', {
      lineUserId: userId,
      lineDisplayName: profile.displayName,
      lastMessage: '[加入好友]',
    });

    await replyOrFallbackOnRedelivery(
      event,
      [
        {
          type: 'text',
          text: `貴賓您好，歡迎來到「${brandName}」🚘\n為方便後續為您發送專屬司機派遣通知，請直接回覆您的【稱呼＋手機號碼】（例如：王先生 0912345678），或直接傳送您欲預約的行程需求，專人將立即為您服務！`,
        },
      ],
      userId
    );
    return;
  }

  if (event.type === 'message' && event.message?.type === 'text') {
    const text = cleanText(event.message.text, 1000);
    if (!text) return;

    const profile = await getLineUserProfile(userId);
    const existingRes = await callSheetBridge('getCustomerByLineId', { lineUserId: userId });
    const existing = existingRes.customer || {};

    const rawParsed = await callGeminiJSON(`
你是「${brandName}」的客服資料解析助手。請分析以下客人訊息，擷取稱呼、手機號碼、以及是否包含完整的包車/機場接送預約需求。
今天是 ${new Date().toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei' })}。
訊息內容：「${text}」
請回傳 JSON：
{
  "customerName": "擷取到的稱呼(如王先生)，無則空字串",
  "customerPhone": "擷取到的台灣手機號碼(如0912345678)，無則空字串",
  "hasTripRequest": true或false,
  "serviceType": "送機 或 接機 或 商務接送 或 臨時預約，無則空字串",
  "pickupTime": "標準化時間 YYYY/MM/DD HH:mm，若無明確日期則空字串",
  "route": "起點 → 終點，無則空字串",
  "paxCar": "人數與車型，無則空字串",
  "price": "若訊息中有提到金額則填純數字，無則空字串"
}
`);
    const parsed = normalizeUserAiResult(rawParsed);

    const mergedName = parsed.customerName || cleanText(existing.customerName, 40) || '';
    const mergedPhone =
      parsed.customerPhone || normalizeTaiwanPhone(existing.customerPhone) || '';

    await callSheetBridge('upsertCustomer', {
      lineUserId: userId,
      lineDisplayName: profile.displayName,
      customerName: mergedName,
      customerPhone: mergedPhone,
      lastMessage: text,
    });

    const hasValidTrip = Boolean(parsed.hasTripRequest && parsed.pickupTime && parsed.route);

    if (hasValidTrip) {
      const effectiveCustomerName = mergedName || profile.displayName || '貴賓';
      const effectiveServiceType = parsed.serviceType || '機場接送';
      const fingerprint = buildTripFingerprint({
        serviceType: effectiveServiceType,
        pickupTime: parsed.pickupTime,
        route: parsed.route,
        customerName: effectiveCustomerName,
      });

      const orderRes = await callSheetBridge('createOrder', {
        tripFingerprint: fingerprint,
        serviceType: effectiveServiceType,
        pickupTime: parsed.pickupTime,
        route: parsed.route,
        paxCar: parsed.paxCar || '待確認',
        price: parsed.price || '待報價',
        customerName: effectiveCustomerName,
        customerPhone: mergedPhone,
        customerLineId: userId,
      });

      const dispatchGroupId = process.env.LINE_DISPATCH_GROUP_ID;
      if (dispatchGroupId && orderRes.orderId) {
        const externalText = buildExternalDispatchText({
          orderId: orderRes.orderId,
          serviceType: effectiveServiceType,
          pickupTime: parsed.pickupTime,
          route: parsed.route,
          paxCar: parsed.paxCar || '待確認',
          price: parsed.price || '待報價',
        });

        await callLineApi('/message/push', {
          to: dispatchGroupId,
          messages: [
            {
              type: 'text',
              text: [
                `📥 收到新預約詢問（已綁定客人 LINE）`,
                `完整路線（內部核對）：${parsed.route}`,
                '',
                `以下為「外發詢車摘要（已隱藏姓名電話與門牌細節，外發前仍請人工核對是否含敏感資訊）」：`,
                '',
                externalText,
              ].join('\n'),
            },
          ],
        });
      }
    }

    const missingFields = [];
    if (!mergedName) missingFields.push('貴姓／稱呼（如：王先生）');
    if (!mergedPhone) missingFields.push('聯絡手機');

    let replyMsg = '收到您的訊息！專人正在為您核對行程與車趟。';
    if (missingFields.length > 0) {
      replyMsg += `\n\n為方便後續為您發送「專屬司機派遣通知」，請再回覆補齊您的：【${missingFields.join('、')}】喔！`;
    } else if (hasValidTrip) {
      replyMsg = `${mergedName} 您好！已收到您的預約需求（${parsed.pickupTime}｜${parsed.route}），客服確認車趟與報價後將為您安排車輛，並於派車完成後發送專屬司機資訊給您。`;
    } else {
      replyMsg = `${mergedName} 您好！您的聯絡資料（${mergedPhone}）已綁定完成，日後派車確認後系統將自動發送司機資訊給您。`;
    }

    await replyOrFallbackOnRedelivery(
      event,
      [{ type: 'text', text: replyMsg }],
      userId
    );
  }
}

// 處理內部調度群組（老闆建單、回填司機、改派與確認推播）
async function handleGroupEvent(event) {
  const { brandName, paymentNote } = getBrandConfig();
  const groupId = cleanText(event.source?.groupId, 80);
  const configuredGroupId = (process.env.LINE_DISPATCH_GROUP_ID || '').trim();

  if (
    event.type === 'join' ||
    (event.type === 'message' && event.message?.text?.trim() === '/id')
  ) {
    await replyOrFallbackOnRedelivery(
      event,
      [
        {
          type: 'text',
          text: `🤖 ${brandName} 調度助理已連線！\n本群組 ID 為：\n${groupId}\n請將此 ID 填入環境變數 LINE_DISPATCH_GROUP_ID。`,
        },
      ],
      groupId
    );
    return;
  }

  if (!configuredGroupId || groupId !== configuredGroupId) return;

  if (event.type === 'postback') {
    const rawData = event.postback?.data;
    if (typeof rawData !== 'string' || !rawData || rawData.length > 300) {
      await replyOrFallbackOnRedelivery(
        event,
        [{ type: 'text', text: '❌ 派車確認按鈕資料格式無效或過長，請重新指派司機。' }],
        groupId
      );
      return;
    }

    const params = new URLSearchParams(rawData);
    if (params.get('action') !== 'confirm_dispatch') return;

    const orderId = normalizeOrderId(params.get('orderId'));
    const driverName = cleanText(params.get('driverName'), 30);
    const driverPlate = normalizeDriverPlate(params.get('driverPlate'));
    const driverPhone = normalizeTaiwanPhone(params.get('driverPhone'));

    if (!orderId || !driverName || !driverPlate || !driverPhone) {
      await replyOrFallbackOnRedelivery(
        event,
        [
          {
            type: 'text',
            text: '❌ 派車確認資料缺少單號或有效司機姓名／車牌／電話，請重新發送指派指令。',
          },
        ],
        groupId
      );
      return;
    }

    // 第一階段：僅記錄司機與「待通知／未綁LINE」狀態，絕不提前標記「已發送」
    const assignRes = await callSheetBridge('assignDriverForOrder', {
      orderId,
      driverName,
      driverPlate,
      driverPhone,
    });

    if (!assignRes.found || !assignRes.order) {
      await replyOrFallbackOnRedelivery(
        event,
        [{ type: 'text', text: `❌ 找不到訂單 #${orderId}，請確認試算表資料。` }],
        groupId
      );
      return;
    }

    const order = assignRes.order;

    if (assignRes.alreadyNotified) {
      await replyOrFallbackOnRedelivery(
        event,
        [
          {
            type: 'text',
            text: `ℹ️ 訂單 #${order.orderId} 已由相同司機（${order.driverName}｜${order.driverPlate}）發送過客人通知，未重複推播。`,
          },
        ],
        groupId
      );
      return;
    }

    if (assignRes.inProgress) {
      await replyOrFallbackOnRedelivery(
        event,
        [
          {
            type: 'text',
            text: `⏳ 訂單 #${order.orderId} 正在處理客人推播中，請勿重複點擊。`,
          },
        ],
        groupId
      );
      return;
    }

    const driverTaskCard = buildDriverTaskText(order, paymentNote);

    if (!order.customerLineId) {
      await replyOrFallbackOnRedelivery(
        event,
        [
          {
            type: 'text',
            text: `⚠️ 已記錄司機指派，但系統找不到「${order.customerName}」的官方 LINE 綁定紀錄，尚未發送客人通知（狀態已記錄為未綁 LINE，明日提醒仍會追蹤）。\n\n👇 給司機的任務卡：\n${driverTaskCard}`,
          },
        ],
        groupId
      );
      return;
    }

    // 第二階段：實際推播給客人；僅在 LINE push 成功後才將狀態更新為「已發送通知／已改派通知」
    const flexMsg = buildCustomerFlexMessage(order, assignRes.isReassign);
    try {
      await callLineApi('/message/push', {
        to: order.customerLineId,
        messages: [flexMsg],
      });
    } catch (pushErr) {
      await callSheetBridge('recordDispatchNotifyResult', {
        orderId: order.orderId,
        success: false,
        isReassign: assignRes.isReassign,
        error: pushErr?.message || 'LINE push failed',
      });

      await replyOrFallbackOnRedelivery(
        event,
        [
          {
            type: 'text',
            text: `⚠️ 司機資料已寫入試算表，但推送 LINE 通知給「${order.customerName}」失敗（訂單已標記為通知失敗並納入提醒追蹤，請確認客人是否封鎖官方帳號或稍後重試）。\n\n👇 給司機的任務卡：\n${driverTaskCard}`,
          },
        ],
        groupId
      );
      return;
    }

    await callSheetBridge('recordDispatchNotifyResult', {
      orderId: order.orderId,
      success: true,
      isReassign: assignRes.isReassign,
    });

    await replyOrFallbackOnRedelivery(
      event,
      [
        {
          type: 'text',
          text: `✅ 已成功推送${assignRes.isReassign ? '【司機異動更新】' : '【派車通知】'}給 ${order.customerName}！\n\n👇 以下為「給司機的任務資訊卡」，請直接長按複製轉傳給 ${order.driverName} 司機：\n\n${driverTaskCard}`,
        },
      ],
      groupId
    );
    return;
  }

  if (event.type === 'message' && event.message?.type === 'text') {
    const text = cleanText(event.message.text, 1000);
    if (!text) return;
    const todayStr = new Date().toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei' });

    const rawParsed = await callGeminiJSON(`
你是「${brandName}」內部調度群組的 AI 派車解析器。今天是 ${todayStr}。
請判斷老闆或客服發送的這則訊息屬於哪一種意圖：
- "assign_driver"：指定司機、回填司機資料、或臨時更換/改派司機（包含司機姓名、車牌或電話）。
- "create_order"：建立一筆新的派車訂單（包含日期時間、路線、客人姓名/電話/價格，但還沒有指定司機）。
- "ignore"：一般閒聊、非派車指令。

訊息內容：「${text}」

請嚴格回傳 JSON：
{
  "intent": "assign_driver 或 create_order 或 ignore",
  "orderId": "若有提到單號如 MV261210-01 則填入(不含#)，無則空字串",
  "serviceType": "送機 或 接機 或 商務接送 或 臨時預約，無則空字串",
  "pickupTime": "標準化時間 YYYY/MM/DD HH:mm，若無明確日期則空字串",
  "route": "起點 → 終點，無則空字串",
  "paxCar": "人數與車型，無則空字串",
  "price": "純數字金額，無則空字串",
  "customerName": "客人稱呼(如王先生)，無則空字串",
  "customerPhone": "客人電話，無則空字串",
  "driverName": "司機姓名，無則空字串",
  "driverPlate": "車牌號碼，無則空字串",
  "driverPhone": "司機電話，無則空字串"
}
`);
    const parsed = normalizeGroupAiResult(rawParsed);

    if (parsed.intent === 'ignore') return;

    if (parsed.intent === 'create_order') {
      const missingOrderFields = [];
      if (!parsed.pickupTime) missingOrderFields.push('用車日期時間（如 2026/12/10 09:00）');
      if (!parsed.route) missingOrderFields.push('起訖路線');
      if (!parsed.customerName) missingOrderFields.push('客人稱呼');

      if (missingOrderFields.length > 0) {
        await replyOrFallbackOnRedelivery(
          event,
          [
            {
              type: 'text',
              text: `⚠️ 建單資訊尚未齊全，請補上：【${missingOrderFields.join('、')}】後再傳一次。`,
            },
          ],
          groupId
        );
        return;
      }

      let customerLineId = '';
      let customerPhone = parsed.customerPhone || '';
      let bindNotice = '⚠️ 尚未綁定客人 LINE';

      if (parsed.customerName || parsed.customerPhone) {
        const custRes = await callSheetBridge('findCustomerByNameOrPhone', {
          customerName: parsed.customerName,
          customerPhone: parsed.customerPhone,
        });
        if (custRes.customer) {
          customerLineId = custRes.customer.lineUserId || '';
          customerPhone =
            customerPhone || normalizeTaiwanPhone(custRes.customer.customerPhone) || '';
          if (customerLineId) {
            bindNotice = '已精確關聯客人 LINE';
          }
        } else if (custRes.ambiguous) {
          bindNotice =
            custRes.reason === 'generic_salutation_requires_phone'
              ? '⚠️ 僅有一般稱呼（未附電話），為防綁錯人未自動關聯 LINE'
              : '⚠️ 找到多筆同名或同電話客戶，為防綁錯人未自動關聯 LINE';
        }
      }

      const effectiveServiceType = parsed.serviceType || '機場接送';
      const fingerprint = buildTripFingerprint({
        serviceType: effectiveServiceType,
        pickupTime: parsed.pickupTime,
        route: parsed.route,
        customerName: parsed.customerName,
      });

      const orderRes = await callSheetBridge('createOrder', {
        tripFingerprint: fingerprint,
        serviceType: effectiveServiceType,
        pickupTime: parsed.pickupTime,
        route: parsed.route,
        paxCar: parsed.paxCar || '依預約安排',
        price: parsed.price || '',
        customerName: parsed.customerName,
        customerPhone,
        customerLineId,
      });

      const externalText = buildExternalDispatchText({
        orderId: orderRes.orderId,
        serviceType: effectiveServiceType,
        pickupTime: parsed.pickupTime,
        route: parsed.route,
        paxCar: parsed.paxCar || '依預約安排',
        price: parsed.price || '',
      });

      await replyOrFallbackOnRedelivery(
        event,
        [
          {
            type: 'text',
            text: [
              `✅ 已建檔 #${orderRes.orderId}（${bindNotice}）！`,
              `以下為「外發詢車摘要（已隱藏姓名電話與門牌細節，外發前仍請人工核對）」：`,
              '',
              externalText,
            ].join('\n'),
          },
        ],
        groupId
      );
      return;
    }

    if (parsed.intent === 'assign_driver') {
      let driverName = parsed.driverName;
      let driverPlate = parsed.driverPlate;
      let driverPhone = parsed.driverPhone;

      if (driverName && (!driverPlate || !driverPhone)) {
        const drvRes = await callSheetBridge('getDriverByName', { driverName });
        if (drvRes.ambiguous) {
          await replyOrFallbackOnRedelivery(
            event,
            [
              {
                type: 'text',
                text: `⚠️ 司機名單中有多位「${driverName}」，請在訊息中一併提供車牌與電話。`,
              },
            ],
            groupId
          );
          return;
        }
        if (drvRes.driver) {
          driverPlate = driverPlate || normalizeDriverPlate(drvRes.driver.driverPlate);
          driverPhone = driverPhone || normalizeTaiwanPhone(drvRes.driver.driverPhone);
        }
      }

      if (!driverName || !driverPlate || !driverPhone) {
        await replyOrFallbackOnRedelivery(
          event,
          [
            {
              type: 'text',
              text: `⚠️ 司機資訊尚未齊全或格式有誤（需包含有效司機姓名、車牌、電話），請補齊後再傳一次。\n目前辨識：姓名「${driverName || '缺'}」｜車牌「${driverPlate || '缺'}」｜電話「${driverPhone || '缺'}」`,
            },
          ],
          groupId
        );
        return;
      }

      const fingerprint =
        parsed.pickupTime && parsed.route && parsed.customerName
          ? buildTripFingerprint({
              serviceType: parsed.serviceType || '機場接送',
              pickupTime: parsed.pickupTime,
              route: parsed.route,
              customerName: parsed.customerName,
            })
          : '';

      const orderRes = await callSheetBridge('findOrderByFingerprintOrId', {
        orderId: parsed.orderId,
        tripFingerprint: fingerprint,
        pickupTime: parsed.pickupTime,
        customerName: parsed.customerName,
      });

      if (orderRes.ambiguous && Array.isArray(orderRes.candidates)) {
        const candidateLines = orderRes.candidates.map(
          (c) => `• #${c.orderId}｜${c.pickupTime}｜${c.customerName}｜${c.route}`
        );
        await replyOrFallbackOnRedelivery(
          event,
          [
            {
              type: 'text',
              text: [
                '⚠️ 找到多筆可能符合的訂單，為避免派錯車，請在訊息中明確帶上「單號」後再傳一次：',
                ...candidateLines,
              ].join('\n'),
            },
          ],
          groupId
        );
        return;
      }

      if (!orderRes.order) {
        const hint = parsed.orderId
          ? `找不到單號 #${parsed.orderId}，請確認單號是否正確。`
          : '找不到對應的預約訂單，請在訊息中帶上「單號（如 MV261210-01）」或完整「日期時間＋乘客稱呼」。';
        await replyOrFallbackOnRedelivery(
          event,
          [{ type: 'text', text: `⚠️ ${hint}` }],
          groupId
        );
        return;
      }

      const order = orderRes.order;
      const isReassign = isCustomerAlreadyNotified(order.dispatchStatus);
      const postbackData = new URLSearchParams({
        action: 'confirm_dispatch',
        orderId: order.orderId,
        driverName: truncateChars(driverName, 16),
        driverPlate,
        driverPhone,
      }).toString();

      if (postbackData.length > 300) {
        await replyOrFallbackOnRedelivery(
          event,
          [
            {
              type: 'text',
              text: '⚠️ 司機或單號字串過長，超過 LINE 按鈕限制（300 字元），請精簡司機稱呼後重試。',
            },
          ],
          groupId
        );
        return;
      }

      // LINE Buttons Template 規範：有 title 時 title <= 40 字、text <= 60 字、label <= 20 字
      const templateTitle = truncateChars(
        isReassign ? `🔄 改派確認｜#${order.orderId}` : `📋 派車確認｜#${order.orderId}`,
        40
      );
      const templateText = truncateChars(
        `${ truncateChars(order.customerName, 10) }｜${order.pickupTime}\n${ truncateChars(driverName, 10) } ${driverPlate}`,
        60
      );
      const actionLabel = truncateChars(
        isReassign ? '✅ 確認改派並通知客人' : '✅ 確認派車並通知客人',
        20
      );

      const detailSummaryMsg = {
        type: 'text',
        text: [
          `🔎 請核對派車內容（單號 #${order.orderId}）：`,
          `◉ 乘客：${order.customerName}（${order.customerLineId ? '已綁定 LINE' : '⚠️ 未綁定 LINE'}）`,
          `◉ 時間：${order.pickupTime}`,
          `◉ 路線：${order.route}`,
          `◉ 司機：${driverName}｜${driverPlate}｜${driverPhone}`,
        ].join('\n'),
      };

      const confirmTemplateMsg = {
        type: 'template',
        altText: truncateChars(`請確認派車資訊：#${order.orderId} ${order.customerName} → ${driverName}`, 400),
        template: {
          type: 'buttons',
          title: templateTitle,
          text: templateText,
          actions: [
            {
              type: 'postback',
              label: actionLabel,
              data: postbackData,
            },
          ],
        },
      };

      await replyOrFallbackOnRedelivery(
        event,
        [detailSummaryMsg, confirmTemplateMsg],
        groupId
      );
    }
  }
}

function shouldProcessGroupEvent(event) {
  const groupId = cleanText(event.source?.groupId, 80);
  if (!groupId) return false;
  if (
    event.type === 'join' ||
    (event.type === 'message' && event.message?.text?.trim() === '/id')
  ) {
    return true;
  }
  const configuredGroupId = (process.env.LINE_DISPATCH_GROUP_ID || '').trim();
  return Boolean(configuredGroupId && groupId === configuredGroupId);
}

export const handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  const headers = event.headers || {};
  const signature = headers['x-line-signature'] || headers['X-Line-Signature'];
  const rawBody = event.isBase64Encoded
    ? Buffer.from(event.body || '', 'base64')
    : Buffer.from(event.body || '', 'utf8');
  const channelSecret = process.env.LINE_CHANNEL_SECRET;

  if (!verifyLineSignature(rawBody, signature, channelSecret)) {
    return { statusCode: 401, body: 'Invalid Signature' };
  }

  let payload;
  try {
    payload = JSON.parse(rawBody.toString('utf8'));
    if (!payload || !Array.isArray(payload.events)) throw new Error('Invalid events');
  } catch {
    return { statusCode: 400, body: 'Invalid webhook payload' };
  }

  const events = payload.events;
  let hasFailure = false;

  for (const lineEvent of events) {
    const sourceType = lineEvent?.source?.type;
    if (sourceType !== 'user' && sourceType !== 'group') {
      continue;
    }
    if (sourceType === 'group' && !shouldProcessGroupEvent(lineEvent)) {
      continue;
    }

    const webhookEventId = cleanText(lineEvent.webhookEventId, 100);
    const sourceId = cleanText(
      lineEvent.source?.userId || lineEvent.source?.groupId || '',
      80
    );

    try {
      if (webhookEventId) {
        const claimRes = await callSheetBridge('claimWebhookEvent', {
          webhookEventId,
          eventType: cleanText(lineEvent.type, 40),
          sourceType,
          sourceId,
          payloadJson: JSON.stringify(lineEvent),
        });
        if (claimRes.duplicate) {
          continue;
        }
      }

      if (sourceType === 'user') {
        await handleUserEvent(lineEvent);
      } else if (sourceType === 'group') {
        await handleGroupEvent(lineEvent);
      }

      if (webhookEventId) {
        await callSheetBridge('completeWebhookEvent', { webhookEventId });
      }
    } catch (err) {
      hasFailure = true;
      console.error('Event processing failed:', err?.message || 'Unknown error');
      if (webhookEventId) {
        await callSheetBridge('failWebhookEvent', {
          webhookEventId,
          eventType: cleanText(lineEvent.type, 40),
          sourceType,
          sourceId,
          error: err?.message || 'Event processing failed',
          payloadJson: JSON.stringify(lineEvent),
        }).catch(() => {});
      }
    }
  }

  if (hasFailure) {
    return { statusCode: 500, body: 'Event processing failed' };
  }

  return { statusCode: 200, body: 'OK' };
};
