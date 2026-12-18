'use strict';

const { parsePhoneNumberFromString } = require('libphonenumber-js');
const { digestKey, issueProof, checkProof } = require('./proof');

const RATE_WINDOW = 10 * 60_000;
const RATE_LIMITS = { challenge: 60, submit: 30 };
const DUPLICATE_TTL = 10 * 60_000;
const DELIVERY_LEASE = 30_000;
const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];

const clean = (value, max) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function normalizePhone(value) {
  if (typeof value !== 'string' || value.length > 32) return null;
  const input = value.trim();
  if (!/^\+?[\d\s().-]+$/.test(input)) return null;
  const digits = input.replace(/\D/g, '');
  let national;
  if (input.startsWith('+')) {
    if (!/^7\d{10}$/.test(digits)) return null;
    national = digits.slice(1);
  } else if (digits.length === 10) {
    national = digits;
  } else if (/^[78]\d{10}$/.test(digits)) {
    national = digits.slice(1);
  } else {
    return null;
  }
  const normalized = `+7${national}`;
  if (!parsePhoneNumberFromString(normalized)?.isValid()) return null;
  return { normalized, formatted: `+7 (${national.slice(0, 3)}) ${national.slice(3, 6)}-${national.slice(6, 8)}-${national.slice(8)}` };
}

function telegramText(lead, now) {
  const time = new Date(now).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' });
  const lines = [
    '#toropov 🔔 <b>Новая заявка — Стас Торопов</b>',
    '',
    `<b>Форма:</b> ${esc(lead.form)}`,
    `<b>Телефон:</b> ${esc(lead.phone)}`,
    '',
    `<b>Страница:</b> ${esc(lead.page || '—')} | <b>Время:</b> ${esc(time)} (МСК)`,
  ];
  if (lead.utm.length) lines.push(`<b>UTM:</b> ${esc(lead.utm.map(([key, value]) => `${key}: ${value}`).join(' / '))}`);
  return lines.join('\n');
}

async function sendTelegram(payload, env, request = fetch) {
  const token = env.TELEGRAM_BOT_TOKEN;
  const chat = env.TELEGRAM_CHAT_ID;
  if (!token || !chat) return 'configuration';

  let url;
  try {
    url = new URL(env.TELEGRAM_API_BASE || 'https://api.telegram.org');
  } catch {
    return 'configuration';
  }
  const relayKey = env.TELEGRAM_RELAY_KEY;
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      (url.origin !== 'https://api.telegram.org' && !relayKey)) return 'configuration';
  url.pathname = `${url.pathname.replace(/\/$/, '')}/bot${token}/sendMessage`;

  try {
    const response = await request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(relayKey && url.origin !== 'https://api.telegram.org' ? { 'X-Relay-Key': relayKey } : {}),
      },
      body: JSON.stringify({ chat_id: chat, ...payload }),
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    });
    const data = await response.json().catch(() => null);
    if (response.ok && data?.ok === true) return 'sent';
    if (response.status < 500 && (response.status >= 400 || data?.ok === false)) return 'rejected';
  } catch {
    // The response can be lost after Telegram has already accepted the message.
  }
  return 'unknown';
}

async function handleLead(body, meta, { state, secret, send }) {
  const deny = (status, reason, headers) => {
    meta.log(reason);
    return { status, body: { ok: false, code: reason }, headers };
  };
  const success = { status: 200, body: { ok: true } };
  const now = meta.now();
  const rate = async () => {
    const key = digestKey(secret, `rate-${meta.action}`, meta.network);
    const retryAfter = await state.takeRate(key, RATE_LIMITS[meta.action], RATE_WINDOW, now);
    return retryAfter ? deny(429, 'rate_limit', { 'Retry-After': String(retryAfter) }) : null;
  };

  if (meta.action === 'challenge') {
    const limited = await rate();
    if (limited) return limited;
    return { status: 200, body: { ok: true, challenge: issueProof(secret, meta.origin, now) } };
  }

  if ([body.company, body.site].some((value) => clean(value, 50))) {
    meta.log('honeypot');
    return { status: 200, body: { ok: true, accepted: false } };
  }
  const proofError = checkProof(body.proof, secret, meta.origin, now);
  if (proofError) return deny(403, proofError);
  if (body.consent !== true || typeof body.company !== 'string') return deny(422, 'form_fields');
  const phone = normalizePhone(body.phone);
  if (!phone) return deny(422, 'phone_invalid');

  const page = clean(body.page_url, 300);
  if (page) {
    try {
      if (new URL(page).origin !== meta.origin) return deny(422, 'page_origin');
    } catch {
      return deny(422, 'page_origin');
    }
  }

  // Invalid requests have already been rejected without consuming YDB usage or a shared IP's quota.
  const limited = await rate();
  if (limited) return limited;
  const proofKey = digestKey(secret, 'used-proof', body.proof.nonce);
  const phoneKey = digestKey(secret, 'recent-phone', phone.normalized);
  const reserved = await state.reserve(proofKey, phoneKey, meta.owner, body.proof.expiresAt, now + DELIVERY_LEASE, now);
  if (reserved === 'duplicate') {
    meta.log('duplicate');
    return { status: 200, body: { ok: true, accepted: false } };
  }
  if (reserved === 'pending') return deny(409, 'delivery_pending', { 'Retry-After': '2' });
  if (reserved === 'replay') return deny(403, 'proof_replay');
  if (reserved !== 'reserved') return deny(503, 'storage_unavailable');

  const lead = {
    form: clean(body.form_name, 200) || 'не указана',
    phone: phone.formatted,
    page,
    utm: UTM_KEYS.map((key) => [key.slice(4), clean(body[key], 120)]).filter(([, value]) => value),
  };
  const outcome = await send({ text: telegramText(lead, now), parse_mode: 'HTML', disable_web_page_preview: true });
  if (outcome === 'sent') {
    try {
      await state.finish(phoneKey, meta.owner, meta.now() + DUPLICATE_TTL);
    } catch {
      meta.log('delivery_state_unavailable');
    }
    meta.log('accepted');
    return success;
  }
  if (outcome === 'rejected' || outcome === 'configuration') {
    await state.finish(phoneKey, meta.owner, null);
    return deny(outcome === 'configuration' ? 503 : 502, `telegram_${outcome}`);
  }
  return deny(502, 'telegram_unknown');
}

module.exports = { handleLead, normalizePhone, sendTelegram };
