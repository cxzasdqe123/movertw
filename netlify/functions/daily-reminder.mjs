// 每日 21:00 (Asia/Taipei) 自動掃描明日未派車或未完成客人通知之訂單並提醒調度群組
const MAX_LINE_TEXT_LENGTH = 4400;
const MAX_MESSAGES_PER_PUSH = 5;

function formatOrderReminderLine(order) {
  const status = String(order.dispatchStatus || '待派車').trim();
  const isUnnotified =
    order.pendingType === 'unnotified' ||
    (status && status !== '待派車' && !status.startsWith('已發送'));
  const tag = isUnnotified ? `⚠️[${status}]` : '🔴[待派車]';
  const orderId = order.orderId || '未編號';
  const pickupTime = order.pickupTime || '時間待確認';
  const customerName = order.customerName || '貴賓';
  const route = order.route || '路線待確認';
  return `• ${tag} #${orderId}｜${pickupTime}｜${customerName}｜${route}`;
}

export function buildReminderTextChunks(brandName, tomorrowPrefix, pendingOrders) {
  const header = [
    `⏰ 【${brandName} 明日派車與通知安全提醒】`,
    `明天（${tomorrowPrefix}）尚有 ${pendingOrders.length} 筆訂單未完成派車或客人通知：`,
    '',
  ].join('\n');
  const footer =
    '\n\n請盡快完成派車確認或人工補通知客人（回覆單號與司機資訊即可觸發確認按鈕）！';

  const lines = pendingOrders.map(formatOrderReminderLine);
  const chunks = [];
  let current = header;

  for (const line of lines) {
    const safeLine =
      line.length > 500 ? `${line.slice(0, 497)}...` : line;
    const candidate = current.endsWith('\n')
      ? `${current}${safeLine}`
      : `${current}\n${safeLine}`;

    if (candidate.length + footer.length > MAX_LINE_TEXT_LENGTH && current !== header) {
      chunks.push(current);
      current = `⏰ 【${brandName} 明日提醒（續頁 ${chunks.length + 1}）】\n${safeLine}`;
    } else {
      current = candidate;
    }
  }

  chunks.push(`${current}${footer}`);
  return chunks;
}

export const handler = async () => {
  const brandName = process.env.BRAND_NAME || '車旅所';
  const dispatchGroupId = process.env.LINE_DISPATCH_GROUP_ID;
  const lineToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  const sheetUrl = process.env.SHEET_BRIDGE_URL;
  const sheetSecret = process.env.SHEET_BRIDGE_SECRET;

  if (!dispatchGroupId || !lineToken || !sheetUrl || !sheetSecret) {
    return { statusCode: 200, body: 'Missing required env vars, skipped.' };
  }

  // Calculate tomorrow in Taipei independently of the host's local timezone.
  const taipeiNow = new Date(Date.now() + 8 * 60 * 60 * 1000);
  taipeiNow.setUTCDate(taipeiNow.getUTCDate() + 1);
  const yyyy = taipeiNow.getUTCFullYear();
  const mm = String(taipeiNow.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(taipeiNow.getUTCDate()).padStart(2, '0');
  const tomorrowPrefix = `${yyyy}/${mm}/${dd}`;

  const res = await fetch(sheetUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      secret: sheetSecret,
      action: 'getPendingTomorrowOrders',
      data: { tomorrowPrefix },
    }),
    signal: AbortSignal.timeout(10000),
  });

  if (!res.ok) throw new Error('Sheet bridge HTTP failure');
  const result = await res.json();
  if (!result.ok || !Array.isArray(result.orders)) {
    throw new Error('Sheet bridge rejected request');
  }

  const pendingOrders = result.orders;
  if (pendingOrders.length === 0) {
    return { statusCode: 200, body: 'All tomorrow orders dispatched.' };
  }

  const textChunks = buildReminderTextChunks(brandName, tomorrowPrefix, pendingOrders);

  for (let i = 0; i < textChunks.length; i += MAX_MESSAGES_PER_PUSH) {
    const batch = textChunks
      .slice(i, i + MAX_MESSAGES_PER_PUSH)
      .map((text) => ({ type: 'text', text }));

    const pushRes = await fetch('https://api.line.me/v2/bot/message/push', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${lineToken}`,
      },
      body: JSON.stringify({
        to: dispatchGroupId,
        messages: batch,
      }),
      signal: AbortSignal.timeout(10000),
    });

    if (!pushRes.ok) throw new Error('LINE reminder push failed');
  }

  return { statusCode: 200, body: `Reminded ${pendingOrders.length} pending orders.` };
};
