'use strict';

// Local-only state substitute. Each method completes atomically on the Node event loop.
function createMemoryState() {
  const rates = new Map();
  const proofs = new Map();
  const phones = new Map();

  function active(rows, key, now) {
    for (const [id, row] of rows) {
      if (row.expires <= now) rows.delete(id);
    }
    return rows.get(key);
  }

  return {
    async takeRate(key, limit, windowMs, now) {
      const row = active(rates, key, now) || { hits: 0, expires: now + windowMs };
      if (row.hits >= limit) return Math.ceil((row.expires - now) / 1000);
      row.hits += 1;
      rates.set(key, row);
      return 0;
    },
    async reserve(proofKey, phoneKey, owner, proofExpires, pendingExpires, now) {
      if (active(proofs, proofKey, now)) return 'replay';
      proofs.set(proofKey, { expires: proofExpires });
      const row = active(phones, phoneKey, now);
      if (row) return row.sent ? 'duplicate' : 'pending';
      phones.set(phoneKey, { owner, expires: pendingExpires });
      return 'reserved';
    },
    async finish(phoneKey, owner, sentExpires) {
      const row = phones.get(phoneKey);
      if (!row || row.owner !== owner || row.sent) return;
      if (sentExpires === null) phones.delete(phoneKey);
      else phones.set(phoneKey, { owner, expires: sentExpires, sent: true });
    },
  };
}

module.exports = { createMemoryState };
