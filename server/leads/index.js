/* Yandex Cloud Functions: index.handler, Node.js 22. */
'use strict';

const { randomUUID } = require('node:crypto');
const { isIP } = require('node:net');
const { handleLead, sendTelegram } = require('./lead-handler');
const { createYdbState } = require('./state');

const ORIGINS = ['https://stastoropov.ru', 'https://www.stastoropov.ru', 'https://stastoropov-site.vercel.app'];
const MAX_BODY_BYTES = 4096;

function clientNetwork(ip) {
  const address = String(ip || '');
  const family = isIP(address);
  if (family === 4) return address;
  if (family !== 6 || address.includes('%')) return null;
  const canonical = new URL(`http://[${address}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([a-f0-9]{1,4}):([a-f0-9]{1,4})$/.exec(canonical);
  if (mapped) {
    return mapped.slice(1).flatMap((part) => {
      const word = Number.parseInt(part, 16);
      return [word >> 8, word & 255];
    }).join('.');
  }
  const [left, right] = canonical.split('::');
  const prefix = left ? left.split(':') : [];
  if (right !== undefined) {
    const suffix = right ? right.split(':') : [];
    prefix.push(...Array(8 - prefix.length - suffix.length).fill('0'), ...suffix);
  }
  return `${prefix.slice(0, 4).join(':')}::/64`;
}

function createHandler({
  state,
  secret,
  send,
  origins = ORIGINS,
  now = Date.now,
  logger = (entry) => console.log(JSON.stringify(entry)),
}) {
  return async (event, context) => {
    const requestId = randomUUID();
    let action = 'request';
    const log = (reason) => logger({ event: 'lead', reason, action, requestId });
    const incoming = Object.fromEntries(Object.entries(event?.headers || {}).map(([key, value]) => [key.toLowerCase(), value]));
    const origin = incoming.origin;
    const allowed = origins.includes(origin);
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      Vary: 'Origin',
      ...(allowed ? { 'Access-Control-Allow-Origin': origin } : {}),
    };
    const respond = (statusCode, body, extraHeaders) => ({
      statusCode, headers: { ...headers, ...extraHeaders }, body: body ? JSON.stringify(body) : '',
    });
    const reject = (status, reason, extraHeaders) => {
      log(reason);
      return respond(status, { ok: false, code: reason }, extraHeaders);
    };

    // Raw invocations can supply their own event object. Match it to the independent runtime context.
    if (!context?.requestId || event?.requestContext?.requestId !== context.requestId) return reject(403, 'integration');
    const method = event.httpMethod || event.requestContext?.httpMethod;
    if (method !== 'POST' && method !== 'OPTIONS') return reject(405, 'method', { Allow: 'POST, OPTIONS' });
    if (!allowed) return reject(403, 'origin');
    if (method === 'OPTIONS') return respond(204, null, { 'Access-Control-Max-Age': '600' });
    if (!/^application\/json(?:\s*;|$)/i.test(incoming['content-type'] || '')) return reject(415, 'content_type');

    // Only the Cloud Functions router identity supplies the client IP.
    const network = clientNetwork(event.requestContext?.identity?.sourceIp);
    if (!network) return reject(403, 'client_ip');

    const raw = event.body;
    if (typeof raw !== 'string') return reject(400, 'json');
    if (Buffer.byteLength(raw) > (event.isBase64Encoded ? Math.ceil(MAX_BODY_BYTES / 3) * 4 : MAX_BODY_BYTES)) {
      return reject(413, 'body_size');
    }
    const decoded = event.isBase64Encoded ? Buffer.from(raw, 'base64') : raw;
    if (Buffer.byteLength(decoded) > MAX_BODY_BYTES) return reject(413, 'body_size');
    let body;
    try {
      body = JSON.parse(decoded);
    } catch {
      return reject(400, 'json');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return reject(400, 'json');
    if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32) return reject(503, 'configuration');

    action = body.action === 'challenge' ? 'challenge' : 'submit';
    try {
      const result = await handleLead(body, { origin, network, now, log, action, owner: requestId }, { state, secret, send });
      return respond(result.status, result.body, result.headers);
    } catch {
      return reject(503, 'storage_unavailable');
    }
  };
}

module.exports = {
  createHandler,
  handler: createHandler({
    state: createYdbState(process.env),
    secret: process.env.LEAD_PROOF_SECRET,
    send: (payload) => sendTelegram(payload, process.env),
  }),
};
