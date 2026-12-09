import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import {
  handler as webhook,
  buildTripFingerprint,
  maskRouteForExternalDispatch,
} from '../netlify/functions/line-webhook.mjs';
import {
  handler as reminder,
  buildReminderTextChunks,
} from '../netlify/functions/daily-reminder.mjs';

function setup(t) {
  const before = { ...process.env };
  Object.assign(process.env, {
    LINE_CHANNEL_SECRET: 'test-secret',
    LINE_CHANNEL_ACCESS_TOKEN: 'test-token',
    LINE_DISPATCH_GROUP_ID: 'test-group',
    SHEET_BRIDGE_URL: 'https://example.invalid/bridge',
    SHEET_BRIDGE_SECRET: 'test-bridge-secret',
    GEMINI_API_KEY: 'test-ai',
  });
  t.after(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in before)) delete process.env[key];
    }
    Object.assign(process.env, before);
  });
}

function signed(payload, base64 = false) {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return {
    httpMethod: 'POST',
    body: base64 ? Buffer.from(body).toString('base64') : body,
    isBase64Encoded: base64,
    headers: {
      'x-line-signature': crypto
        .createHmac('sha256', process.env.LINE_CHANNEL_SECRET)
        .update(body)
        .digest('base64'),
    },
  };
}

function createInMemoryBridge(secret = 'test-bridge-secret') {
  const code = readFileSync(
    new URL('../google-apps-script/SheetBridge.gs', import.meta.url),
    'utf8'
  );
  const sheets = new Map();
  let lockCount = 0;
  let activeLocks = 0;

  function makeSheet() {
    const rows = [];
    const getRange = (r1, c1, numRows = 1, numCols = 1) => {
      const range = {
        setValues(matrix) {
          for (let r = 0; r < numRows; r++) {
            const rowIdx = r1 - 1 + r;
            while (rows.length <= rowIdx) rows.push([]);
            for (let c = 0; c < numCols; c++) {
              const colIdx = c1 - 1 + c;
              while (rows[rowIdx].length <= colIdx) rows[rowIdx].push('');
              rows[rowIdx][colIdx] = matrix[r][c];
            }
          }
          return range;
        },
        setValue(val) {
          return range.setValues([[val]]);
        },
        getValues() {
          const out = [];
          for (let r = 0; r < numRows; r++) {
            const src = rows[r1 - 1 + r] || [];
            const line = [];
            for (let c = 0; c < numCols; c++) {
              line.push(src[c1 - 1 + c] ?? '');
            }
            out.push(line);
          }
          return out;
        },
        setFontWeight: () => range,
        setBackground: () => range,
        setFontColor: () => range,
      };
      return range;
    };

    return {
      rows,
      getRange,
      setFrozenRows() {},
      appendRow(arr) {
        rows.push([...arr]);
      },
      getDataRange() {
        return {
          getValues() {
            return rows.map((r) => [...r]);
          },
        };
      },
    };
  }

  function formatTaipeiDate(date, pattern) {
    const tpe = new Date(date.getTime() + 8 * 3600 * 1000);
    const yyyy = String(tpe.getUTCFullYear());
    const yy = yyyy.slice(-2);
    const MM = String(tpe.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(tpe.getUTCDate()).padStart(2, '0');
    const HH = String(tpe.getUTCHours()).padStart(2, '0');
    const mm = String(tpe.getUTCMinutes()).padStart(2, '0');
    const ss = String(tpe.getUTCSeconds()).padStart(2, '0');
    if (pattern === 'yyMMdd') return `${yy}${MM}${dd}`;
    if (pattern === 'yyyy/MM/dd HH:mm') return `${yyyy}/${MM}/${dd} ${HH}:${mm}`;
    return `${yyyy}/${MM}/${dd} ${HH}:${mm}:${ss}`;
  }

  const context = vm.createContext({
    Date,
    PropertiesService: {
      getScriptProperties: () => ({ getProperty: () => secret }),
    },
    LockService: {
      getScriptLock: () => ({
        waitLock() {
          lockCount++;
          activeLocks++;
        },
        releaseLock() {
          activeLocks--;
        },
      }),
    },
    Utilities: {
      formatDate: (date, _tz, pattern) => formatTaipeiDate(date, pattern),
    },
    ContentService: {
      MimeType: { JSON: 'json' },
      createTextOutput: (text) => ({ setMimeType: () => JSON.parse(text) }),
    },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ({
        getSheetByName: (name) => sheets.get(name) || null,
        insertSheet: (name) => {
          const s = makeSheet();
          sheets.set(name, s);
          return s;
        },
      }),
    },
  });

  new vm.Script(code).runInContext(context);

  return {
    sheets,
    getLockStats: () => ({ lockCount, activeLocks }),
    invoke(bodyStr) {
      return context.doPost({ postData: { contents: bodyStr } });
    },
  };
}

test('webhook validates raw signatures, base64, malformed JSON and verification events', async (t) => {
  setup(t);
  t.mock.method(globalThis, 'fetch', () => {
    throw new Error('Unexpected network call');
  });
  assert.equal((await webhook({ httpMethod: 'GET' })).statusCode, 405);
  assert.equal((await webhook({ httpMethod: 'POST', body: '{}' })).statusCode, 401);
  const event = signed({ events: [] });
  assert.equal((await webhook({ ...event, body: event.body + ' ' })).statusCode, 401);
  assert.equal((await webhook(event)).statusCode, 200);
  assert.equal((await webhook(signed({ events: [] }, true))).statusCode, 200);
  for (const body of ['{', 'null', '{"events":{}}']) {
    assert.equal((await webhook(signed(body))).statusCode, 400);
  }
});

test('unconfigured and other groups cannot trigger dispatch processing', async (t) => {
  setup(t);
  t.mock.method(globalThis, 'fetch', () => {
    throw new Error('Unauthorized network call');
  });
  const payload = {
    events: [
      {
        webhookEventId: 'evt-unauth-group',
        type: 'message',
        source: { type: 'group', groupId: 'other-group' },
        message: { type: 'text', text: '派車' },
      },
    ],
  };
  assert.equal((await webhook(signed(payload))).statusCode, 200);
  delete process.env.LINE_DISPATCH_GROUP_ID;
  assert.equal((await webhook(signed(payload))).statusCode, 200);
});

test('follow binds customer before replying using the correct bridge and LINE URLs', async (t) => {
  setup(t);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, options });
    if (url.includes('/profile/')) return Response.json({ displayName: 'Test guest' });
    if (url === process.env.SHEET_BRIDGE_URL) {
      assert.equal(JSON.parse(options.body).action, 'upsertCustomer');
      assert.equal(JSON.parse(options.body).secret, 'test-bridge-secret');
      return Response.json({ ok: true });
    }
    assert.equal(url, 'https://api.line.me/v2/bot/message/reply');
    return Response.json({});
  });
  await webhook(
    signed({
      events: [{ type: 'follow', source: { type: 'user', userId: 'guest' }, replyToken: 'test-reply' }],
    })
  );
  assert.equal(calls.length, 3);
});

test('reminder skips without credentials and sends only nonempty pending results', async (t) => {
  setup(t);
  delete process.env.SHEET_BRIDGE_SECRET;
  assert.match((await reminder()).body, /skipped/);
  process.env.SHEET_BRIDGE_SECRET = 'test-bridge-secret';
  let pending = [];
  const pushes = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    if (url === process.env.SHEET_BRIDGE_URL) {
      assert.equal(body.action, 'getPendingTomorrowOrders');
      assert.equal(body.data.tomorrowPrefix, '2027/01/01');
      return Response.json({ ok: true, orders: pending });
    }
    assert.equal(url, 'https://api.line.me/v2/bot/message/push');
    assert.equal(body.to, 'test-group');
    pushes.push(body);
    return Response.json({});
  });
  t.mock.method(Date, 'now', () => Date.parse('2026-12-31T15:59:00Z'));
  assert.match((await reminder()).body, /All tomorrow/);
  assert.equal(pushes.length, 0);
  pending = [{ orderId: 'TEST-1', pickupTime: '2027/01/01 09:00', customerName: 'Test', route: 'A → B' }];
  assert.match((await reminder()).body, /Reminded 1/);
  assert.equal(pushes.length, 1);
});

test('reminder does not report success on bridge or LINE API failure', async (t) => {
  setup(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: false }));
  await assert.rejects(reminder, /bridge rejected/);
  t.mock.restoreAll();
  t.mock.method(globalThis, 'fetch', async (url) =>
    url === process.env.SHEET_BRIDGE_URL
      ? Response.json({ ok: true, orders: [{ orderId: 'TEST-1' }] })
      : new Response('', { status: 429 })
  );
  await assert.rejects(reminder, /push failed/);
});

test('Apps Script parses and rejects absent or incorrect bridge secrets before reading Sheets', () => {
  const code = readFileSync(
    new URL('../google-apps-script/SheetBridge.gs', import.meta.url),
    'utf8'
  );
  let secret;
  const context = vm.createContext({
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => secret }) },
    ContentService: {
      MimeType: { JSON: 'json' },
      createTextOutput: (text) => ({ setMimeType: () => JSON.parse(text) }),
    },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => {
        throw new Error('Unexpected Sheet access');
      },
    },
  });
  new vm.Script(code).runInContext(context);
  assert.equal(context.doPost({ postData: { contents: '{}' } }).error, 'Unauthorized');
  secret = 'expected';
  assert.equal(
    context.doPost({ postData: { contents: '{"secret":"wrong"}' } }).error,
    'Unauthorized'
  );
});

test('two-stage dispatch marks notified only after LINE push succeeds, prevents double push, and keeps failed/unbound in tomorrow reminder', async (t) => {
  setup(t);
  const bridge = createInMemoryBridge();
  let failCustomerPush = true;
  const customerPushes = [];
  const groupReplies = [];

  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === process.env.SHEET_BRIDGE_URL) {
      return Response.json(bridge.invoke(options.body));
    }
    const body = JSON.parse(options.body);
    if (url.endsWith('/message/push') && body.to === 'U-cust-1') {
      if (failCustomerPush) {
        return new Response('Blocked', { status: 400 });
      }
      customerPushes.push(body);
      return Response.json({});
    }
    if (url.endsWith('/message/reply')) {
      groupReplies.push(body);
      return Response.json({});
    }
    if (url.endsWith('/message/push') && body.to === 'test-group') {
      return Response.json({});
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  // Seed 2 orders for 2027/01/01: one bound to LINE, one unbound
  const boundOrder = bridge.invoke(
    JSON.stringify({
      secret: 'test-bridge-secret',
      action: 'createOrder',
      data: {
        orderId: 'MV270101-01',
        tripFingerprint: '202701010900_送機_台北市士林區_桃園機場_王大明',
        serviceType: '送機',
        pickupTime: '2027/01/01 09:00',
        route: '台北市士林區士東路228號5樓 → 桃園機場第一航廈',
        customerName: '王大明',
        customerPhone: '0912345678',
        customerLineId: 'U-cust-1',
      },
    })
  );
  assert.equal(boundOrder.ok, true);

  bridge.invoke(
    JSON.stringify({
      secret: 'test-bridge-secret',
      action: 'createOrder',
      data: {
        orderId: 'MV270101-02',
        tripFingerprint: '202701011400_接機_桃園機場_台北市信義區_李小華',
        serviceType: '接機',
        pickupTime: '2027/01/01 14:00',
        route: '桃園機場 → 台北市信義區松仁路100號',
        customerName: '李小華',
        customerPhone: '0922333444',
        customerLineId: '',
      },
    })
  );

  const makePostback = (eventId, orderId, driverName = '陳司機') =>
    signed({
      events: [
        {
          webhookEventId: eventId,
          type: 'postback',
          replyToken: `reply-${eventId}`,
          source: { type: 'group', groupId: 'test-group' },
          postback: {
            data: new URLSearchParams({
              action: 'confirm_dispatch',
              orderId,
              driverName,
              driverPlate: 'RAA-1234',
              driverPhone: '0988777666',
            }).toString(),
          },
        },
      ],
    });

  // 1) Push to customer fails -> status must be 已指派通知失敗 (NOT 已發送!)
  const resFail = await webhook(makePostback('evt-pb-1', 'MV270101-01'));
  assert.equal(resFail.statusCode, 200);
  assert.equal(customerPushes.length, 0);

  // 2) Unbound customer -> status must be 已指派未綁LINE (NOT 已發送!)
  const resUnbound = await webhook(makePostback('evt-pb-2', 'MV270101-02'));
  assert.equal(resUnbound.statusCode, 200);

  // Both failed-notify and unbound orders must STILL appear in tomorrow's pending reminder!
  t.mock.method(Date, 'now', () => Date.parse('2026-12-31T13:00:00Z'));
  const pendingCheck1 = bridge.invoke(
    JSON.stringify({
      secret: 'test-bridge-secret',
      action: 'getPendingTomorrowOrders',
      data: { tomorrowPrefix: '2027/01/01' },
    })
  );
  assert.equal(pendingCheck1.orders.length, 2);
  assert.match(pendingCheck1.orders[0].dispatchStatus, /^已指派通知失敗/);
  assert.match(pendingCheck1.orders[1].dispatchStatus, /^已指派未綁LINE/);

  // 3) Retry confirm_dispatch when customer push succeeds -> marks 已發送通知
  failCustomerPush = false;
  const resOk = await webhook(makePostback('evt-pb-3', 'MV270101-01'));
  assert.equal(resOk.statusCode, 200);
  assert.equal(customerPushes.length, 1);

  // 4) Duplicate click on confirm_dispatch with same driver -> blocked, no 2nd push!
  const resDupClick = await webhook(makePostback('evt-pb-4', 'MV270101-01'));
  assert.equal(resDupClick.statusCode, 200);
  assert.equal(customerPushes.length, 1);
  assert.match(groupReplies.at(-1).messages[0].text, /未重複推播/);

  // Now MV270101-01 is notified, so only MV270101-02 (unbound) remains in pending tomorrow!
  const pendingCheck2 = bridge.invoke(
    JSON.stringify({
      secret: 'test-bridge-secret',
      action: 'getPendingTomorrowOrders',
      data: { tomorrowPrefix: '2027/01/01' },
    })
  );
  assert.equal(pendingCheck2.orders.length, 1);
  assert.equal(pendingCheck2.orders[0].orderId, 'MV270101-02');
  assert.ok(bridge.getLockStats().lockCount > 0);
  assert.equal(bridge.getLockStats().activeLocks, 0);
});

test('webhookEventId deduplicates redelivered events and returns 500 on failed events while recording failure for retry', async (t) => {
  setup(t);
  const bridge = createInMemoryBridge();
  let failReply = true;
  let profileCalls = 0;

  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === process.env.SHEET_BRIDGE_URL) {
      return Response.json(bridge.invoke(options.body));
    }
    if (url.includes('/profile/')) {
      profileCalls++;
      return Response.json({ displayName: 'Lin' });
    }
    if (url.endsWith('/message/reply')) {
      if (failReply) return new Response('LINE 500', { status: 500 });
      return Response.json({});
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  const followPayload = {
    events: [
      {
        webhookEventId: 'evt-follow-unique-1',
        type: 'follow',
        replyToken: 'rt-1',
        source: { type: 'user', userId: 'U-retry-1' },
      },
    ],
  };

  // First attempt fails at LINE reply -> returns 500 and logs failed status in WebhookEvents
  const firstAttempt = await webhook(signed(followPayload));
  assert.equal(firstAttempt.statusCode, 500);
  assert.equal(profileCalls, 1);

  // Redelivery after transient outage succeeds -> allowed because status was 'failed'
  failReply = false;
  const secondAttempt = await webhook(signed(followPayload));
  assert.equal(secondAttempt.statusCode, 200);
  assert.equal(profileCalls, 2);

  // Third delivery with same webhookEventId -> skipped completely because status is 'completed'
  const thirdAttempt = await webhook(signed(followPayload));
  assert.equal(thirdAttempt.statusCode, 200);
  assert.equal(profileCalls, 2);
});

test('Sheets prevents formula injection, preserves leading zero phones & Date objects, and blocks ambiguous customer/order matches', () => {
  const bridge = createInMemoryBridge();

  // Formula injection attempt + phone preservation
  bridge.invoke(
    JSON.stringify({
      secret: 'test-bridge-secret',
      action: 'upsertCustomer',
      data: {
        lineUserId: 'U-wang-1',
        lineDisplayName: '=IMPORTXML("http://evil","//a")',
        customerName: '王先生',
        customerPhone: '0912345678',
        lastMessage: '+886912345678',
      },
    })
  );

  const rawCustomerRow = bridge.sheets.get('Customers').rows[1];
  assert.equal(rawCustomerRow[1], '\'=IMPORTXML("http://evil","//a")');
  assert.equal(rawCustomerRow[3], "'0912345678");
  assert.equal(rawCustomerRow[4], "'+886912345678");

  // Generic salutation "王先生" without phone must NOT auto-bind to avoid binding wrong Mr. Wang
  const genericLookup = bridge.invoke(
    JSON.stringify({
      secret: 'test-bridge-secret',
      action: 'findCustomerByNameOrPhone',
      data: { customerName: '王先生', customerPhone: '' },
    })
  );
  assert.equal(genericLookup.customer, null);
  assert.equal(genericLookup.ambiguous, true);

  // Exact phone lookup binds unambiguously
  const phoneLookup = bridge.invoke(
    JSON.stringify({
      secret: 'test-bridge-secret',
      action: 'findCustomerByNameOrPhone',
      data: { customerName: '王先生', customerPhone: '0912-345-678' },
    })
  );
  assert.equal(phoneLookup.customer?.lineUserId, 'U-wang-1');

  // Same-day morning & evening orders for same customer must NOT merge
  const fpMorning = buildTripFingerprint({
    serviceType: '送機',
    pickupTime: '2026/12/20 08:00',
    route: '台北市信義區松壽路1號 → 桃園機場',
    customerName: '王先生',
  });
  const fpEvening = buildTripFingerprint({
    serviceType: '接機',
    pickupTime: '2026/12/20 21:30',
    route: '桃園機場 → 台北市信義區松壽路1號',
    customerName: '王先生',
  });
  assert.notEqual(fpMorning, fpEvening);

  const o1 = bridge.invoke(
    JSON.stringify({
      secret: 'test-bridge-secret',
      action: 'createOrder',
      data: {
        tripFingerprint: fpMorning,
        serviceType: '送機',
        pickupTime: '2026/12/20 08:00',
        route: '台北市信義區松壽路1號 → 桃園機場',
        customerName: '王先生',
      },
    })
  );
  const o2 = bridge.invoke(
    JSON.stringify({
      secret: 'test-bridge-secret',
      action: 'createOrder',
      data: {
        tripFingerprint: fpEvening,
        serviceType: '接機',
        pickupTime: '2026/12/20 21:30',
        route: '桃園機場 → 台北市信義區松壽路1號',
        customerName: '王先生',
      },
    })
  );
  assert.notEqual(o1.orderId, o2.orderId);

  // Ambiguous lookup by date-only + customerName returns ambiguous: true with candidates
  const ambigOrder = bridge.invoke(
    JSON.stringify({
      secret: 'test-bridge-secret',
      action: 'findOrderByFingerprintOrId',
      data: { pickupTime: '2026/12/20', customerName: '王先生' },
    })
  );
  assert.equal(ambigOrder.order, null);
  assert.equal(ambigOrder.ambiguous, true);
  assert.equal(ambigOrder.candidates.length, 2);

  // Wrong explicit orderId never falls back to fuzzy match
  const wrongId = bridge.invoke(
    JSON.stringify({
      secret: 'test-bridge-secret',
      action: 'findOrderByFingerprintOrId',
      data: { orderId: 'MV999999-99', pickupTime: '2026/12/20 08:00', customerName: '王先生' },
    })
  );
  assert.equal(wrongId.order, null);

  // Simulate Google Sheets auto-converting Pickup_Time into a JS Date object & stripping leading 0 on phone
  const ordersSheet = bridge.sheets.get('Orders');
  ordersSheet.rows[1][3] = new Date('2026-12-20T00:00:00Z'); // 2026/12/20 08:00 Asia/Taipei
  ordersSheet.rows[1][8] = 912345678;
  const pendingFromDateObj = bridge.invoke(
    JSON.stringify({
      secret: 'test-bridge-secret',
      action: 'getPendingTomorrowOrders',
      data: { tomorrowPrefix: '2026/12/20' },
    })
  );
  assert.equal(pendingFromDateObj.orders.length, 2);
  assert.equal(pendingFromDateObj.orders[0].customerPhone, '0912345678');
});

test('external dispatch masking, LINE template limits, and large reminder batching conform to platform constraints', async (t) => {
  assert.equal(
    maskRouteForExternalDispatch('台北市士林區士東路228巷5弄12號5樓 → 桃園國際機場第一航廈'),
    '台北市士林區士東路（門牌派車後提供） → 桃園國際機場第一航廈'
  );

  // Verify large reminder list chunks stay < 5000 chars and batch <= 5 messages per push
  const hugeOrders = Array.from({ length: 120 }, (_, idx) => ({
    orderId: `MV270101-${String(idx + 1).padStart(3, '0')}`,
    pickupTime: '2027/01/01 08:30',
    customerName: `測試貴賓${idx + 1}`,
    route: '台北市大安區忠孝東路四段 → 桃園國際機場第二航廈出境大廳',
    dispatchStatus: idx % 3 === 0 ? '已指派未綁LINE(2026/12/31 20:00:00)' : '待派車',
  }));
  const chunks = buildReminderTextChunks('車旅所', '2027/01/01', hugeOrders);
  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 5000);
  }

  // Test assign_driver button template constraints (title <= 40, text <= 60, label <= 20, data <= 300)
  setup(t);
  const bridge = createInMemoryBridge();
  bridge.invoke(
    JSON.stringify({
      secret: 'test-bridge-secret',
      action: 'createOrder',
      data: {
        orderId: 'MV270105-01',
        tripFingerprint: 'fp-1',
        serviceType: '送機',
        pickupTime: '2027/01/05 06:30',
        route: '台北市中山區南京東路三段200號 → 桃園國際機場第二航廈',
        customerName: '歐陽測試貴賓名字很長先生',
        customerLineId: 'U-long',
      },
    })
  );

  let sentReplyBody = null;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === process.env.SHEET_BRIDGE_URL) {
      return Response.json(bridge.invoke(options.body));
    }
    if (url.includes('generativelanguage.googleapis.com')) {
      return Response.json({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    intent: 'assign_driver',
                    orderId: '#MV270105-01',
                    driverName: '司機名字超級無敵長測試陳大哥',
                    driverPlate: 'raa-8888',
                    driverPhone: '+886-911-222-333',
                  }),
                },
              ],
            },
          },
        ],
      });
    }
    if (url.endsWith('/message/reply')) {
      sentReplyBody = JSON.parse(options.body);
      return Response.json({});
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  const res = await webhook(
    signed({
      events: [
        {
          webhookEventId: 'evt-assign-template-1',
          type: 'message',
          replyToken: 'rt-assign',
          source: { type: 'group', groupId: 'test-group' },
          message: { type: 'text', text: '#MV270105-01 派給陳大哥 RAA-8888 0911222333' },
        },
      ],
    })
  );
  assert.equal(res.statusCode, 200);
  const tplMsg = sentReplyBody.messages.find((m) => m.type === 'template');
  assert.ok(tplMsg);
  assert.ok(Array.from(tplMsg.template.title).length <= 40);
  assert.ok(Array.from(tplMsg.template.text).length <= 60);
  assert.ok(Array.from(tplMsg.template.actions[0].label).length <= 20);
  assert.ok(tplMsg.template.actions[0].data.length <= 300);
});
