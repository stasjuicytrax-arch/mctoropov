'use strict';

const { createHash, createHmac, randomBytes, timingSafeEqual } = require('node:crypto');

const PROOF_TTL = 5 * 60_000;
const DIFFICULTY = 13;

function digestKey(secret, domain, value) {
  return createHmac('sha256', secret).update(JSON.stringify([domain, value])).digest('hex');
}

function signature(secret, origin, nonce, expiresAt) {
  return digestKey(secret, 'lead-proof-v1', [origin, nonce, expiresAt, DIFFICULTY]);
}

function issueProof(secret, origin, now) {
  const nonce = randomBytes(24).toString('hex');
  const expiresAt = now + PROOF_TTL;
  return { nonce, expiresAt, difficulty: DIFFICULTY, signature: signature(secret, origin, nonce, expiresAt) };
}

function checkProof(proof, secret, origin, now) {
  if (!proof || typeof proof.nonce !== 'string' || !/^[a-f0-9]{48}$/.test(proof.nonce) ||
      typeof proof.signature !== 'string' || !/^[a-f0-9]{64}$/.test(proof.signature) ||
      proof.difficulty !== DIFFICULTY || !Number.isSafeInteger(proof.expiresAt) ||
      !Number.isInteger(proof.counter) || proof.counter < 0 || proof.counter >= 2 ** 20) {
    return 'proof_invalid';
  }
  const expected = signature(secret, origin, proof.nonce, proof.expiresAt);
  if (!timingSafeEqual(Buffer.from(proof.signature, 'hex'), Buffer.from(expected, 'hex'))) return 'proof_invalid';
  if (proof.expiresAt <= now) return 'proof_expired';
  if (proof.expiresAt > now + PROOF_TTL) return 'proof_invalid';

  const hash = createHash('sha256').update(`${proof.nonce}:${proof.counter}`).digest();
  return hash.readUInt16BE() < 2 ** (16 - DIFFICULTY) ? null : 'proof_invalid';
}

module.exports = { digestKey, issueProof, checkProof };
