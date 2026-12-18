'use strict';

const { createHash, randomUUID } = require('node:crypto');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHandler } = require('../leads/index.js');
const { normalizePhone, sendTelegram } = require('../leads/lead-handler.js');
const { createMemoryState } = require('./memory-lead-state.cjs');

const ORIGIN = 'https://stastoropov.ru';
const BODY = {
  phone: '+7 (912) 345-67-89',
  consent: true,
  company: '',
  page_url: ORIGIN + '/weddings?utm_campaign=%D1%82%D0%B5%D1%81%D1%82',
  form_name: 'Секция «Готовое мероприятие за 7 дней» · Свадьба · долистали до формы сами',
  utm_source: 'search<&>',
};

function fixture({ state = createMemoryState(), send } = {}) {
  const events = [];
  const deliveries = [];
  let time = Date.UTC(2026, 11, 17, 7, 15, 0);
  const setup = () => createHandler({
    state,
    secret: 'test-only-secret-that-never-leaves-this-process',
    now: () => time,
    logger: (event) => events.push(event),
    send: async (payload) => {
      deliveries.push(payload);
      return send ? send() : 'sent';
    },
  });
  const request = async (data, options = {}) => {
    const requestId = randomUUID();
    const handler = options.handler || setup();
    const result = await handler({
      httpMethod: options.method ?? 'POST',
      headers: { Origin: options.origin === undefined ? ORIGIN : options.origin, 'Content-Type': 'application/json', ...options.headers },
      body: options.raw ?? JSON.stringify(data),
      isBase64Encoded: options.base64,
      requestContext: { requestId, identity: { sourceIp: options.ip || '192.0.2.10' } },
    }, { requestId: options.contextId || requestId });
    return { status: result.statusCode, headers: result.headers, body: result.body && JSON.parse(result.body) };
  };
  return {
    request,
    events,
    deliveries,
    advance: (delta) => { time += delta; },
    async proof(options) {
      const response = await request({ action: 'challenge' }, options);
      assert.equal(response.status, 200);
      const challenge = response.body.challenge;
      const cutoff = 2 ** (16 - challenge.difficulty);
      for (let counter = 0; counter < 2 ** 20; counter += 1) {
        const hash = createHash('sha256').update(`${challenge.nonce}:${counter}`).digest().readUInt16BE();
        if (hash < cutoff) return { ...challenge, counter };
      }
      assert.fail('Fixture challenge did not resolve');
    },
  };
}

test('phone variants normalize together, including landlines and Kazakhstan', () => {
  for (const phone of ['+7 (912) 345-67-89', '8 912 345-67-89', '9123456789', '79123456789']) {
    assert.deepEqual(normalizePhone(phone), { normalized: '+79123456789', formatted: '+7 (912) 345-67-89' });
  }
  assert.equal(normalizePhone('8 (342) 210-00-00')?.normalized, '+73422100000');
  assert.equal(normalizePhone('+7 7172 55-55-55')?.normalized, '+77172555555');
  for (const phone of ['+7 000 000 00 00', '912345678', '+1 212 555 0100', '+7 912ABC3456789', 79123456789]) {
    assert.equal(normalizePhone(phone), null);
  }
});

test('enforces HTTP integration, CORS allowlist, type, JSON and payload limit', async () => {
  const { request } = fixture();
  const preflight = await request(null, { method: 'OPTIONS' });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers['Access-Control-Allow-Origin'], ORIGIN);
  assert.equal(preflight.headers['Cache-Control'], 'no-store');
  assert.equal(preflight.headers['Access-Control-Max-Age'], '600');
  assert.equal((await request(null, { method: 'GET' })).status, 405);
  assert.equal((await request(BODY, { contextId: 'other' })).body.code, 'integration');
  for (const origin of [null, 'https://example.test']) {
    const result = await request(BODY, { origin });
    assert.equal(result.status, 403);
    assert.equal(result.headers['Access-Control-Allow-Origin'], undefined);
  }
  assert.equal((await request(BODY, { headers: { 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal((await request(null, { raw: '!' })).status, 400);
  assert.equal((await request([])).status, 400);
  assert.equal((await request(null, { raw: '{}'.repeat(2050) })).status, 413);
  const encoded = Buffer.from(JSON.stringify({ action: 'challenge' })).toString('base64');
  assert.equal((await request(null, { raw: encoded, base64: true })).status, 200);
});

test('checks missing, invalid and expired proof and reports all refusals without lead data', async () => {
  const f = fixture();
  assert.equal((await f.request(BODY)).body.code, 'proof_invalid');
  const proof = await f.proof();
  assert.equal((await f.request({ ...BODY, proof: { ...proof, signature: '0'.repeat(64) } })).body.code, 'proof_invalid');
  assert.equal((await f.request({ ...BODY, proof: { ...proof, difficulty: 0 } })).body.code, 'proof_invalid');
  const otherSite = 'https://www.stastoropov.ru';
  assert.equal((await f.request({ ...BODY, proof }, { origin: otherSite })).body.code, 'proof_invalid');
  f.advance(300_000);
  assert.equal((await f.request({ ...BODY, proof })).body.code, 'proof_expired');
  assert.equal(f.deliveries.length, 0);
  assert.ok(f.events.every((entry) => Object.keys(entry).sort().join() === 'action,event,reason,requestId'));
  assert.ok(!JSON.stringify(f.events).includes(BODY.phone));
});

test('honeypot, invalid form data and foreign source page do not reach the transport', async () => {
  const f = fixture();
  const proof = await f.proof();
  const trap = await f.request({ ...BODY, proof, company: 'filled' });
  assert.deepEqual(trap.body, { ok: true, accepted: false });
  assert.equal((await f.request({ ...BODY, proof, consent: 'true' })).body.code, 'form_fields');
  assert.equal((await f.request({ ...BODY, proof, company: undefined })).body.code, 'form_fields');
  assert.equal((await f.request({ ...BODY, proof, phone: '+7 (000) 000-00-00' })).body.code, 'phone_invalid');
  assert.equal((await f.request({ ...BODY, proof, page_url: 'https://example.test/' })).body.code, 'page_origin');
  assert.equal(f.deliveries.length, 0);
  assert.ok(f.events.some(({ reason }) => reason === 'honeypot'));
});

test('one-time proof, canonical phone deduplication and exact content for the real forms', async () => {
  const f = fixture();
  const proof = await f.proof();
  const res = await f.request({ ...BODY, proof, name: 'injected', message: 'injected' });
  assert.deepEqual(res.body, { ok: true });
  assert.deepEqual(f.deliveries[0], {
    text: [
      '#toropov 🔔 <b>Новая заявка — Стас Торопов</b>',
      '',
      '<b>Форма:</b> ' + BODY.form_name,
      '<b>Телефон:</b> ' + BODY.phone,
      '',
      '<b>Страница:</b> ' + BODY.page_url + ' | <b>Время:</b> 17.12.2026, 10:15:00 (МСК)',
      '<b>UTM:</b> source: search&lt;&amp;&gt;',
    ].join('\n'),
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  });
  assert.equal((await f.request({ ...BODY, proof })).body.code, 'proof_replay');
  const fromAnotherForm = await f.request({
    ...BODY, form_name: 'Окно «Обсудим ваше событие»', phone: '89123456789', proof: await f.proof(),
  }, { ip: '192.0.2.80' });
  assert.deepEqual(fromAnotherForm.body, { ok: true, accepted: false });
  assert.equal((await f.request({ ...BODY, phone: '+7 (912) 345-67-90', proof: await f.proof() })).status, 200);
  assert.equal(f.deliveries.length, 2);
  f.advance(600_001);
  assert.equal((await f.request({ ...BODY, proof: await f.proof() })).status, 200);
  assert.equal(f.deliveries.length, 3);
});

test('simultaneous deliveries reserve the number across function instances', async () => {
  let complete;
  let entered;
  const sending = new Promise((resolve) => { complete = resolve; });
  const started = new Promise((resolve) => { entered = resolve; });
  const f = fixture({ send: () => { entered(); return sending; } });
  const first = f.request({ ...BODY, proof: await f.proof() });
  await started;
  try {
    const result = await f.request({ ...BODY, proof: await f.proof() });
    assert.equal(result.status, 409);
    assert.equal(result.body.code, 'delivery_pending');
  } finally {
    complete('sent');
  }
  assert.equal((await first).status, 200);
  assert.equal(f.deliveries.length, 1);
});

test('definite delivery failure permits retry, ambiguous failure keeps a short lease', async () => {
  const outcomes = ['rejected', 'unknown', 'sent'];
  const f = fixture({ send: () => outcomes.shift() });
  const post = async () => f.request({ ...BODY, proof: await f.proof() });
  assert.equal((await post()).body.code, 'telegram_rejected');
  assert.equal((await post()).body.code, 'telegram_unknown');
  assert.equal((await post()).body.code, 'delivery_pending');
  f.advance(30_001);
  assert.equal((await post()).status, 200);
  assert.equal(f.deliveries.length, 3);
});

test('server rate limits share state and use only router identity across IPv6 spelling variants', async () => {
  const f = fixture();
  const proof = await f.proof({ ip: '2001:db8:0:1::1' });
  for (let i = 0; i < 30; i += 1) {
    const res = await f.request({ ...BODY, proof }, { ip: '2001:db8:0:1::1', headers: { 'X-Forwarded-For': `192.0.2.${i + 1}` } });
    assert.equal(res.status, i === 0 ? 200 : 403);
    if (i > 0) assert.equal(res.body.code, 'proof_replay');
  }
  const limited = await f.request({ ...BODY, proof }, { ip: '2001:0db8:0000:0001:0:0:0:ff' });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers['Retry-After'], '600');
  assert.equal((await f.request({ ...BODY, proof }, { ip: '2001:db8:0:2::1' })).body.code, 'proof_replay');
  f.advance(600_001);
  const newProof = await f.proof({ ip: '2001:db8:0:1::2' });
  assert.equal((await f.request({ ...BODY, proof: newProof }, { ip: '2001:db8:0:1::2' })).status, 200);

  for (let i = 0; i < 60; i += 1) {
    assert.equal((await f.request({ action: 'challenge' }, { ip: '::ffff:192.0.2.11' })).status, 200);
  }
  assert.equal((await f.request({ action: 'challenge' }, { ip: '192.0.2.11' })).status, 429);
});

test('a storage outage does not deliver unchecked submissions', async () => {
  const f = fixture({ state: { takeRate: async () => { throw Error('private storage diagnostic'); } } });
  const result = await f.request({ action: 'challenge' });
  assert.equal(result.status, 503);
  assert.equal(result.body.code, 'storage_unavailable');
  assert.equal(f.deliveries.length, 0);
  assert.ok(!JSON.stringify(f.events).includes('private storage diagnostic'));
  const invalid = await f.request(BODY);
  assert.equal(invalid.body.code, 'proof_invalid');
  assert.equal(f.deliveries.length, 0);
});

test('Telegram transport uses server secrets and requires a confirmed API result', async () => {
  const env = {
    TELEGRAM_BOT_TOKEN: 'test-token',
    TELEGRAM_CHAT_ID: 'test-chat',
    TELEGRAM_API_BASE: 'https://relay.example.test',
    TELEGRAM_RELAY_KEY: 'test-relay-key',
  };
  const payload = { text: 'message' };
  const request = async (url, options) => {
    assert.equal(url.href, 'https://relay.example.test/bottest-token/sendMessage');
    assert.equal(options.headers['X-Relay-Key'], 'test-relay-key');
    assert.equal(options.redirect, 'error');
    assert.deepEqual(JSON.parse(options.body), { chat_id: 'test-chat', ...payload });
    return Response.json({ ok: true });
  };
  assert.equal(await sendTelegram(payload, env, request), 'sent');
  assert.equal(await sendTelegram(payload, env, async () => new Response('unconfirmed')), 'unknown');
  assert.equal(await sendTelegram(payload, env, async () => Response.json({ ok: false }, { status: 400 })), 'rejected');
  assert.equal(await sendTelegram(payload, { ...env, TELEGRAM_RELAY_KEY: '' }, request), 'configuration');
});
