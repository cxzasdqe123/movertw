/**
 * 車行 LINE 自動派車系統｜Google 試算表橋接程式 (SheetBridge.gs)
 * ------------------------------------------------------------
 * 部署方式：
 * 1. 開啟一個新的 Google 試算表。
 * 2. 點選上方選單「擴充功能」>「Apps Script」。
 * 3. 將本檔案程式碼完整貼上並存檔。
 * 4. 在 Apps Script 左側「專案設定」>「指令碼屬性」新增：
 *    - BRIDGE_SECRET : 自訂一組隨機密碼 (需與 Netlify 的 SHEET_BRIDGE_SECRET 相同)
 * 5. 點選右上角「部署」>「新增部署作業」> 類型選「網頁應用程式」：
 *    - 執行身分：我
 *    - 誰可以存取：所有人 (任何人)
 * 6. 複製產生的網頁應用程式 URL，填入 Netlify 環境變數 SHEET_BRIDGE_URL。
 */

const SHEETS_SCHEMA = {
  Orders: [
    'Order_ID',
    'Trip_Fingerprint',
    'Service_Type',
    'Pickup_Time',
    'Route',
    'Pax_Car',
    'Price',
    'Customer_Name',
    'Customer_Phone',
    'Customer_Line_ID',
    'Driver_Name',
    'Driver_Plate',
    'Driver_Phone',
    'Dispatch_Status',
    'Updated_At',
  ],
  Customers: [
    'Line_User_ID',
    'Line_Display_Name',
    'Customer_Name',
    'Customer_Phone',
    'Last_Message',
    'Updated_At',
  ],
  Drivers: [
    'Driver_Name',
    'Driver_Plate',
    'Driver_Phone',
    'Car_Model',
  ],
  WebhookEvents: [
    'Webhook_Event_ID',
    'Event_Type',
    'Source_Type',
    'Source_ID',
    'Status',
    'Error',
    'Payload_JSON',
    'Updated_At',
  ],
};

const GENERIC_SALUTATION_RE = /^[一-龥A-Za-z]{1,2}(先生|小姐|女士|太太|老闆|貴賓|大哥|大姐)$/;

function ensureSheetsInitialized() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  Object.keys(SHEETS_SCHEMA).forEach((sheetName) => {
    let sheet = ss.getSheetByName(sheetName);
    if (!sheet) {
      sheet = ss.insertSheet(sheetName);
      const headers = SHEETS_SCHEMA[sheetName];
      sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
      sheet
        .getRange(1, 1, 1, headers.length)
        .setFontWeight('bold')
        .setBackground('#0F291E')
        .setFontColor('#D4AF37');
      sheet.setFrozenRows(1);
    }
  });
  return ss;
}

function nowTaipei() {
  return Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy/MM/dd HH:mm:ss');
}

function withScriptLock(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

function isDateObject(val) {
  return Boolean(
    val &&
      typeof val === 'object' &&
      Object.prototype.toString.call(val) === '[object Date]' &&
      !isNaN(val.getTime())
  );
}

function cellToText(val) {
  if (val === null || val === undefined) return '';
  if (isDateObject(val)) {
    return Utilities.formatDate(val, 'Asia/Taipei', 'yyyy/MM/dd HH:mm');
  }
  const str = String(val);
  return str.startsWith("'") ? str.slice(1) : str;
}

function cellToPhoneText(val) {
  if (typeof val === 'number' && /^9\d{8}$/.test(String(val))) {
    return '0' + String(val);
  }
  return cellToText(val).trim();
}

function normalizePhoneDigits(val) {
  let digits = cellToPhoneText(val).replace(/\D/g, '');
  if (digits.startsWith('886') && digits.length === 12 && digits.charAt(3) === '9') {
    digits = '0' + digits.slice(3);
  }
  return digits;
}

function toSafeSheetCell(val, forceText) {
  if (val === null || val === undefined) return '';
  const cleaned = String(val)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .trim();
  if (!cleaned) return '';
  const isFormulaLike = /^[=+\-@]|^[\t\r\n]|^\s+[=+\-@]/.test(cleaned);
  if (forceText || isFormulaLike) {
    return cleaned.startsWith("'") ? cleaned : "'" + cleaned;
  }
  return cleaned;
}

function isCustomerNotifiedStatus(status) {
  const s = String(status || '').trim();
  return (
    s.startsWith('已發送') ||
    s.startsWith('已改派通知(') ||
    s.startsWith('已改派更新(')
  );
}

function isOrderClosedOrNotifiedStatus(status) {
  const s = String(status || '').trim();
  return (
    isCustomerNotifiedStatus(s) ||
    s.startsWith('已取消') ||
    s.startsWith('已完成')
  );
}

function doPost(e) {
  try {
    const rawContents = e && e.postData && e.postData.contents ? e.postData.contents : '{}';
    const payload = JSON.parse(rawContents);
    const expectedSecret = PropertiesService.getScriptProperties().getProperty('BRIDGE_SECRET');
    if (!expectedSecret || payload.secret !== expectedSecret) {
      return jsonResponse({ ok: false, error: 'Unauthorized' });
    }

    const action = payload.action;
    const data = payload.data || {};

    switch (action) {
      case 'claimWebhookEvent':
        return jsonResponse(
          withScriptLock(() => {
            const ss = ensureSheetsInitialized();
            return claimWebhookEvent(ss, data);
          })
        );
      case 'completeWebhookEvent':
        return jsonResponse(
          withScriptLock(() => {
            const ss = ensureSheetsInitialized();
            return completeWebhookEvent(ss, data);
          })
        );
      case 'failWebhookEvent':
        return jsonResponse(
          withScriptLock(() => {
            const ss = ensureSheetsInitialized();
            return failWebhookEvent(ss, data);
          })
        );
      case 'upsertCustomer':
        return jsonResponse(
          withScriptLock(() => {
            const ss = ensureSheetsInitialized();
            return upsertCustomer(ss, data);
          })
        );
      case 'getCustomerByLineId': {
        const ss = ensureSheetsInitialized();
        return jsonResponse(getCustomerByLineId(ss, data.lineUserId));
      }
      case 'findCustomerByNameOrPhone': {
        const ss = ensureSheetsInitialized();
        return jsonResponse(findCustomerByNameOrPhone(ss, data));
      }
      case 'createOrder':
        return jsonResponse(
          withScriptLock(() => {
            const ss = ensureSheetsInitialized();
            return createOrder(ss, data);
          })
        );
      case 'findOrderByFingerprintOrId': {
        const ss = ensureSheetsInitialized();
        return jsonResponse(findOrderByFingerprintOrId(ss, data));
      }
      case 'assignDriverForOrder':
        return jsonResponse(
          withScriptLock(() => {
            const ss = ensureSheetsInitialized();
            return assignDriverForOrder(ss, data);
          })
        );
      case 'recordDispatchNotifyResult':
        return jsonResponse(
          withScriptLock(() => {
            const ss = ensureSheetsInitialized();
            return recordDispatchNotifyResult(ss, data);
          })
        );
      case 'updateDispatchAndDriver':
        return jsonResponse(
          withScriptLock(() => {
            const ss = ensureSheetsInitialized();
            return updateDispatchAndDriver(ss, data);
          })
        );
      case 'getDriverByName': {
        const ss = ensureSheetsInitialized();
        return jsonResponse(getDriverByName(ss, data.driverName));
      }
      case 'getPendingTomorrowOrders': {
        const ss = ensureSheetsInitialized();
        return jsonResponse(getPendingTomorrowOrders(ss, data.tomorrowPrefix));
      }
      default:
        return jsonResponse({ ok: false, error: 'Unknown action: ' + action });
    }
  } catch (err) {
    return jsonResponse({ ok: false, error: err.toString() });
  }
}

function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON
  );
}

function parseTaipeiTimestampMs(tsText) {
  const clean = cellToText(tsText).trim();
  const m = clean.match(/^(\d{4})[/-](\d{2})[/-](\d{2})\s+(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return NaN;
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] || '00'}+08:00`;
  return Date.parse(iso);
}

function claimWebhookEvent(ss, data) {
  const eventId = String(data.webhookEventId || '').trim();
  if (!eventId) {
    return { ok: true, duplicate: false };
  }
  const sheet = ss.getSheetByName('WebhookEvents');
  const rows = sheet.getDataRange().getValues();
  const timestamp = nowTaipei();
  const nowMs = Date.now();

  for (let i = rows.length - 1; i >= 1; i--) {
    if (cellToText(rows[i][0]).trim() === eventId) {
      const status = cellToText(rows[i][4]).trim();
      if (status === 'completed') {
        return { ok: true, duplicate: true, status: 'completed' };
      }
      if (status === 'processing') {
        const updatedMs = parseTaipeiTimestampMs(rows[i][7]);
        if (!isNaN(updatedMs) && nowMs - updatedMs < 60000) {
          return { ok: true, duplicate: true, status: 'processing' };
        }
      }
      sheet.getRange(i + 1, 5, 1, 4).setValues([
        [
          'processing',
          '',
          toSafeSheetCell(data.payloadJson || cellToText(rows[i][6]), false),
          toSafeSheetCell(timestamp, true),
        ],
      ]);
      return { ok: true, duplicate: false, retry: true };
    }
  }

  sheet.appendRow([
    toSafeSheetCell(eventId, true),
    toSafeSheetCell(data.eventType || '', false),
    toSafeSheetCell(data.sourceType || '', false),
    toSafeSheetCell(data.sourceId || '', true),
    'processing',
    '',
    toSafeSheetCell(String(data.payloadJson || '').slice(0, 4000), false),
    toSafeSheetCell(timestamp, true),
  ]);

  return { ok: true, duplicate: false, retry: false };
}

function completeWebhookEvent(ss, data) {
  const eventId = String(data.webhookEventId || '').trim();
  if (!eventId) return { ok: true };
  const sheet = ss.getSheetByName('WebhookEvents');
  const rows = sheet.getDataRange().getValues();
  const timestamp = nowTaipei();

  for (let i = rows.length - 1; i >= 1; i--) {
    if (cellToText(rows[i][0]).trim() === eventId) {
      sheet.getRange(i + 1, 5, 1, 2).setValues([['completed', '']]);
      sheet.getRange(i + 1, 8).setValue(toSafeSheetCell(timestamp, true));
      return { ok: true };
    }
  }
  return { ok: true };
}

function failWebhookEvent(ss, data) {
  const eventId = String(data.webhookEventId || '').trim();
  const errText = String(data.error || 'Event processing failed').slice(0, 500);
  const sheet = ss.getSheetByName('WebhookEvents');
  const timestamp = nowTaipei();

  if (eventId) {
    const rows = sheet.getDataRange().getValues();
    for (let i = rows.length - 1; i >= 1; i--) {
      if (cellToText(rows[i][0]).trim() === eventId) {
        sheet.getRange(i + 1, 5, 1, 2).setValues([
          ['failed', toSafeSheetCell(errText, false)],
        ]);
        sheet.getRange(i + 1, 8).setValue(toSafeSheetCell(timestamp, true));
        return { ok: true };
      }
    }
  }

  sheet.appendRow([
    toSafeSheetCell(eventId || 'no-event-id', true),
    toSafeSheetCell(data.eventType || '', false),
    toSafeSheetCell(data.sourceType || '', false),
    toSafeSheetCell(data.sourceId || '', true),
    'failed',
    toSafeSheetCell(errText, false),
    toSafeSheetCell(String(data.payloadJson || '').slice(0, 4000), false),
    toSafeSheetCell(timestamp, true),
  ]);
  return { ok: true };
}

function rowToCustomerObj(row) {
  return {
    lineUserId: cellToText(row[0]).trim(),
    lineDisplayName: cellToText(row[1]).trim(),
    customerName: cellToText(row[2]).trim(),
    customerPhone: cellToPhoneText(row[3]),
  };
}

function upsertCustomer(ss, data) {
  const sheet = ss.getSheetByName('Customers');
  const rows = sheet.getDataRange().getValues();
  const timestamp = nowTaipei();
  const targetLineId = String(data.lineUserId || '').trim();

  for (let i = 1; i < rows.length; i++) {
    if (cellToText(rows[i][0]).trim() === targetLineId && targetLineId) {
      const nextDisplayName = data.lineDisplayName || cellToText(rows[i][1]);
      const nextCustomerName = data.customerName || cellToText(rows[i][2]);
      const nextCustomerPhone = data.customerPhone || cellToPhoneText(rows[i][3]);
      const nextLastMessage = data.lastMessage || cellToText(rows[i][4]);

      sheet.getRange(i + 1, 2, 1, 5).setValues([
        [
          toSafeSheetCell(nextDisplayName, false),
          toSafeSheetCell(nextCustomerName, false),
          toSafeSheetCell(nextCustomerPhone, true),
          toSafeSheetCell(nextLastMessage, false),
          toSafeSheetCell(timestamp, true),
        ],
      ]);

      return {
        ok: true,
        customer: {
          lineUserId: targetLineId,
          lineDisplayName: String(nextDisplayName || '').trim(),
          customerName: String(nextCustomerName || '').trim(),
          customerPhone: String(nextCustomerPhone || '').trim(),
        },
      };
    }
  }

  sheet.appendRow([
    toSafeSheetCell(targetLineId, true),
    toSafeSheetCell(data.lineDisplayName || '', false),
    toSafeSheetCell(data.customerName || '', false),
    toSafeSheetCell(data.customerPhone || '', true),
    toSafeSheetCell(data.lastMessage || '', false),
    toSafeSheetCell(timestamp, true),
  ]);

  return {
    ok: true,
    customer: {
      lineUserId: targetLineId,
      lineDisplayName: String(data.lineDisplayName || '').trim(),
      customerName: String(data.customerName || '').trim(),
      customerPhone: String(data.customerPhone || '').trim(),
    },
  };
}

function getCustomerByLineId(ss, lineUserId) {
  const target = String(lineUserId || '').trim();
  if (!target) return { ok: true, customer: null };
  const sheet = ss.getSheetByName('Customers');
  const rows = sheet.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (cellToText(rows[i][0]).trim() === target) {
      return { ok: true, customer: rowToCustomerObj(rows[i]) };
    }
  }
  return { ok: true, customer: null };
}

function findCustomerByNameOrPhone(ss, input) {
  const params = typeof input === 'string' ? { query: input } : input || {};
  const rawPhone =
    params.customerPhone || (/\d{7,}/.test(String(params.query || '')) ? params.query : '');
  const phoneDigits = normalizePhoneDigits(rawPhone);
  const targetName = String(
    params.customerName || (!phoneDigits ? params.query : '') || ''
  ).trim();

  if (!phoneDigits && !targetName) {
    return { ok: true, customer: null };
  }

  const sheet = ss.getSheetByName('Customers');
  const rows = sheet.getDataRange().getValues();

  if (phoneDigits.length >= 8) {
    const phoneMatches = [];
    for (let i = rows.length - 1; i >= 1; i--) {
      if (normalizePhoneDigits(rows[i][3]) === phoneDigits) {
        phoneMatches.push(rows[i]);
      }
    }
    if (phoneMatches.length === 0) {
      return { ok: true, customer: null };
    }
    if (phoneMatches.length === 1) {
      return { ok: true, customer: rowToCustomerObj(phoneMatches[0]) };
    }
    if (targetName) {
      const exactBoth = phoneMatches.filter(
        (r) => cellToText(r[2]).trim() === targetName
      );
      if (exactBoth.length === 1) {
        return { ok: true, customer: rowToCustomerObj(exactBoth[0]) };
      }
    }
    return {
      ok: true,
      customer: null,
      ambiguous: true,
      reason: 'multiple_phone_matches',
      candidatesCount: phoneMatches.length,
    };
  }

  const nameMatches = [];
  for (let i = rows.length - 1; i >= 1; i--) {
    if (cellToText(rows[i][2]).trim() === targetName) {
      nameMatches.push(rows[i]);
    }
  }
  if (nameMatches.length === 0) {
    return { ok: true, customer: null };
  }
  if (nameMatches.length > 1 || GENERIC_SALUTATION_RE.test(targetName)) {
    return {
      ok: true,
      customer: null,
      ambiguous: true,
      reason:
        nameMatches.length > 1
          ? 'multiple_name_matches'
          : 'generic_salutation_requires_phone',
      candidatesCount: nameMatches.length,
    };
  }

  return { ok: true, customer: rowToCustomerObj(nameMatches[0]) };
}

function generateNextOrderId(rows, dateTag) {
  const prefix = 'MV' + dateTag + '-';
  let maxSeq = 0;
  for (let i = 1; i < rows.length; i++) {
    const existingId = cellToText(rows[i][0]).trim().toUpperCase();
    if (existingId.startsWith(prefix)) {
      const tail = Number(existingId.slice(prefix.length));
      if (Number.isFinite(tail) && tail > maxSeq) {
        maxSeq = tail;
      }
    }
  }
  return prefix + String(maxSeq + 1).padStart(2, '0');
}

function createOrder(ss, data) {
  const sheet = ss.getSheetByName('Orders');
  const rows = sheet.getDataRange().getValues();
  const dateTag = Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyMMdd');
  const timestamp = nowTaipei();
  const targetFp = String(data.tripFingerprint || '').trim();
  const incomingLineId = String(data.customerLineId || '').trim();

  if (targetFp) {
    for (let i = 1; i < rows.length; i++) {
      const rowFp = cellToText(rows[i][1]).trim();
      const rowStatus = cellToText(rows[i][13]).trim();
      const rowLineId = cellToText(rows[i][9]).trim();
      const sameCustomerOrUnbound =
        !incomingLineId || !rowLineId || incomingLineId === rowLineId;

      if (rowFp === targetFp && rowStatus === '待派車' && sameCustomerOrUnbound) {
        sheet.getRange(i + 1, 3, 1, 8).setValues([
          [
            toSafeSheetCell(data.serviceType || cellToText(rows[i][2]), false),
            toSafeSheetCell(data.pickupTime || cellToText(rows[i][3]), true),
            toSafeSheetCell(data.route || cellToText(rows[i][4]), false),
            toSafeSheetCell(data.paxCar || cellToText(rows[i][5]), false),
            toSafeSheetCell(data.price || cellToText(rows[i][6]), true),
            toSafeSheetCell(data.customerName || cellToText(rows[i][7]), false),
            toSafeSheetCell(data.customerPhone || cellToPhoneText(rows[i][8]), true),
            toSafeSheetCell(incomingLineId || rowLineId, true),
          ],
        ]);
        sheet.getRange(i + 1, 15).setValue(toSafeSheetCell(timestamp, true));
        return { ok: true, orderId: cellToText(rows[i][0]).trim(), updated: true };
      }
    }
  }

  const orderId = String(data.orderId || '').trim() || generateNextOrderId(rows, dateTag);

  sheet.appendRow([
    toSafeSheetCell(orderId, true),
    toSafeSheetCell(targetFp, true),
    toSafeSheetCell(data.serviceType || '機場接送', false),
    toSafeSheetCell(data.pickupTime || '', true),
    toSafeSheetCell(data.route || '', false),
    toSafeSheetCell(data.paxCar || '', false),
    toSafeSheetCell(data.price || '', true),
    toSafeSheetCell(data.customerName || '', false),
    toSafeSheetCell(data.customerPhone || '', true),
    toSafeSheetCell(incomingLineId, true),
    '',
    '',
    '',
    '待派車',
    toSafeSheetCell(timestamp, true),
  ]);

  return { ok: true, orderId: orderId, created: true };
}

function findOrderByFingerprintOrId(ss, data) {
  const sheet = ss.getSheetByName('Orders');
  const rows = sheet.getDataRange().getValues();
  const targetId = String(data.orderId || '')
    .replace(/^#/, '')
    .trim()
    .toUpperCase();
  const targetFp = String(data.tripFingerprint || '').trim();
  const targetCustomerName = String(data.customerName || '').trim();
  const targetPickupDigits = String(data.pickupTime || '')
    .replace(/\D/g, '')
    .slice(0, 12);

  // 1. 單號精確優先：有提供單號時只允許精確匹配，不可模糊退回其他訂單
  if (targetId) {
    const idMatches = [];
    for (let i = rows.length - 1; i >= 1; i--) {
      if (cellToText(rows[i][0]).trim().toUpperCase() === targetId) {
        idMatches.push(rowToOrderObj(rows[i], i + 1));
      }
    }
    if (idMatches.length === 1) {
      return { ok: true, order: idMatches[0] };
    }
    if (idMatches.length > 1) {
      return {
        ok: true,
        order: null,
        ambiguous: true,
        candidates: idMatches.slice(0, 5),
      };
    }
    return { ok: true, order: null, reason: 'order_id_not_found' };
  }

  // 2. 精確行程指紋比對（不使用 substring includes）
  if (targetFp) {
    const fpMatches = [];
    for (let i = rows.length - 1; i >= 1; i--) {
      const rowFp = cellToText(rows[i][1]).trim();
      if (rowFp && rowFp === targetFp) {
        fpMatches.push(rowToOrderObj(rows[i], i + 1));
      }
    }
    if (fpMatches.length === 1) {
      return { ok: true, order: fpMatches[0] };
    }
    if (fpMatches.length > 1) {
      return {
        ok: true,
        order: null,
        ambiguous: true,
        candidates: fpMatches.slice(0, 5),
      };
    }
  }

  // 3. 結構化日期時間＋精確客戶姓名比對；若同日有多筆則回報歧義由人工指定單號
  if (targetCustomerName && targetPickupDigits.length >= 8) {
    const structuredMatches = [];
    for (let i = rows.length - 1; i >= 1; i--) {
      const rowName = cellToText(rows[i][7]).trim();
      const rowPickupDigits = cellToText(rows[i][3]).replace(/\D/g, '');
      if (rowName === targetCustomerName && rowPickupDigits.startsWith(targetPickupDigits)) {
        structuredMatches.push(rowToOrderObj(rows[i], i + 1));
      }
    }
    if (structuredMatches.length === 1) {
      return { ok: true, order: structuredMatches[0] };
    }
    if (structuredMatches.length > 1) {
      return {
        ok: true,
        order: null,
        ambiguous: true,
        candidates: structuredMatches.slice(0, 5),
      };
    }
  }

  return { ok: true, order: null };
}

function assignDriverForOrder(ss, data) {
  const sheet = ss.getSheetByName('Orders');
  const rows = sheet.getDataRange().getValues();
  const timestamp = nowTaipei();
  const targetId = String(data.orderId || '')
    .replace(/^#/, '')
    .trim()
    .toUpperCase();
  const nextDriverName = String(data.driverName || '').trim();
  const nextDriverPlate = String(data.driverPlate || '').trim();
  const nextDriverPhone = String(data.driverPhone || '').trim();

  if (!targetId) {
    return { ok: true, found: false, order: null };
  }

  for (let i = rows.length - 1; i >= 1; i--) {
    if (cellToText(rows[i][0]).trim().toUpperCase() === targetId) {
      const prevDriverName = cellToText(rows[i][10]).trim();
      const prevDriverPlate = cellToText(rows[i][11]).trim();
      const prevDriverPhone = cellToPhoneText(rows[i][12]);
      const prevStatus = cellToText(rows[i][13]).trim();
      const prevUpdatedAt = cellToText(rows[i][14]).trim();
      const customerLineId = cellToText(rows[i][9]).trim();

      const wasNotifiedBefore = isCustomerNotifiedStatus(prevStatus);
      const sameDriver =
        prevDriverName === nextDriverName &&
        prevDriverPlate === nextDriverPlate &&
        normalizePhoneDigits(prevDriverPhone) === normalizePhoneDigits(nextDriverPhone);

      if (sameDriver && wasNotifiedBefore) {
        return {
          ok: true,
          found: true,
          alreadyNotified: true,
          inProgress: false,
          isReassign: false,
          order: rowToOrderObj(rows[i], i + 1),
        };
      }

      if (
        sameDriver &&
        (prevStatus.startsWith('已指派待通知(') || prevStatus.startsWith('已改派待通知('))
      ) {
        const updatedMs = parseTaipeiTimestampMs(prevUpdatedAt);
        if (!isNaN(updatedMs) && Date.now() - updatedMs < 30000) {
          return {
            ok: true,
            found: true,
            alreadyNotified: false,
            inProgress: true,
            isReassign: wasNotifiedBefore,
            order: rowToOrderObj(rows[i], i + 1),
          };
        }
      }

      let stagedStatus;
      if (!customerLineId) {
        stagedStatus = wasNotifiedBefore
          ? `已改派未綁LINE(${timestamp})`
          : `已指派未綁LINE(${timestamp})`;
      } else {
        stagedStatus = wasNotifiedBefore
          ? `已改派待通知(${timestamp})`
          : `已指派待通知(${timestamp})`;
      }

      sheet.getRange(i + 1, 11, 1, 5).setValues([
        [
          toSafeSheetCell(nextDriverName, false),
          toSafeSheetCell(nextDriverPlate, true),
          toSafeSheetCell(nextDriverPhone, true),
          toSafeSheetCell(stagedStatus, false),
          toSafeSheetCell(timestamp, true),
        ],
      ]);

      const updatedRow = sheet.getRange(i + 1, 1, 1, 15).getValues()[0];
      return {
        ok: true,
        found: true,
        alreadyNotified: false,
        inProgress: false,
        isReassign: wasNotifiedBefore,
        order: rowToOrderObj(updatedRow, i + 1),
      };
    }
  }

  return { ok: true, found: false, order: null };
}

function recordDispatchNotifyResult(ss, data) {
  const sheet = ss.getSheetByName('Orders');
  const rows = sheet.getDataRange().getValues();
  const timestamp = nowTaipei();
  const targetId = String(data.orderId || '')
    .replace(/^#/, '')
    .trim()
    .toUpperCase();

  for (let i = rows.length - 1; i >= 1; i--) {
    if (cellToText(rows[i][0]).trim().toUpperCase() === targetId) {
      let finalStatus;
      if (data.success) {
        finalStatus = data.isReassign
          ? `已改派通知(${timestamp})`
          : `已發送通知(${timestamp})`;
      } else {
        finalStatus = data.isReassign
          ? `已改派通知失敗(${timestamp})`
          : `已指派通知失敗(${timestamp})`;
      }

      sheet.getRange(i + 1, 14, 1, 2).setValues([
        [toSafeSheetCell(finalStatus, false), toSafeSheetCell(timestamp, true)],
      ]);

      const updatedRow = sheet.getRange(i + 1, 1, 1, 15).getValues()[0];
      return { ok: true, order: rowToOrderObj(updatedRow, i + 1) };
    }
  }

  return { ok: true, found: false, order: null };
}

// 保留舊 action 相容性，預設僅標記已指派待通知／未綁LINE，不提前偽造「已發送」
function updateDispatchAndDriver(ss, data) {
  return assignDriverForOrder(ss, data);
}

function getDriverByName(ss, driverName) {
  if (!driverName) return { ok: true, driver: null };
  const sheet = ss.getSheetByName('Drivers');
  const rows = sheet.getDataRange().getValues();
  const q = String(driverName).trim();
  const matches = [];

  for (let i = 1; i < rows.length; i++) {
    if (cellToText(rows[i][0]).trim() === q) {
      matches.push({
        driverName: cellToText(rows[i][0]).trim(),
        driverPlate: cellToText(rows[i][1]).trim(),
        driverPhone: cellToPhoneText(rows[i][2]),
        carModel: cellToText(rows[i][3]).trim(),
      });
    }
  }
  if (matches.length === 1) {
    return { ok: true, driver: matches[0] };
  }
  if (matches.length > 1) {
    return { ok: true, driver: null, ambiguous: true };
  }
  return { ok: true, driver: null };
}

function normalizeDatePrefix(text) {
  return String(text || '')
    .trim()
    .replace(/-/g, '/');
}

function getPendingTomorrowOrders(ss, tomorrowPrefix) {
  const targetPrefix = normalizeDatePrefix(tomorrowPrefix);
  if (!targetPrefix) return { ok: true, orders: [] };

  const sheet = ss.getSheetByName('Orders');
  const rows = sheet.getDataRange().getValues();
  const pending = [];

  for (let i = 1; i < rows.length; i++) {
    const pickupTime = normalizeDatePrefix(cellToText(rows[i][3]));
    const status = cellToText(rows[i][13]).trim();
    if (pickupTime.startsWith(targetPrefix) && !isOrderClosedOrNotifiedStatus(status)) {
      const orderObj = rowToOrderObj(rows[i], i + 1);
      orderObj.pendingType =
        !status || status === '待派車' ? 'unassigned' : 'unnotified';
      pending.push(orderObj);
    }
  }
  return { ok: true, orders: pending };
}

function rowToOrderObj(row, rowIndex) {
  return {
    rowIndex: rowIndex,
    orderId: cellToText(row[0]).trim(),
    tripFingerprint: cellToText(row[1]).trim(),
    serviceType: cellToText(row[2]).trim(),
    pickupTime: cellToText(row[3]).trim(),
    route: cellToText(row[4]).trim(),
    paxCar: cellToText(row[5]).trim(),
    price: cellToText(row[6]).trim(),
    customerName: cellToText(row[7]).trim(),
    customerPhone: cellToPhoneText(row[8]),
    customerLineId: cellToText(row[9]).trim(),
    driverName: cellToText(row[10]).trim(),
    driverPlate: cellToText(row[11]).trim(),
    driverPhone: cellToPhoneText(row[12]),
    dispatchStatus: cellToText(row[13]).trim(),
    updatedAt: cellToText(row[14]).trim(),
  };
}
