'use strict';

const DB_TIMEOUT_MS = 3_000;
const PROOF_STORAGE_GRACE_MS = 30_000;
const MAX_RATE_DENIALS = 2_048;

async function connect(connectionString) {
  const parsed = new URL(connectionString);
  if (parsed.protocol !== 'grpcs:' || !parsed.searchParams.get('database')?.startsWith('/')) {
    throw new Error('Invalid LEAD_YDB_CONNECTION_STRING');
  }
  const [{ Driver }, { query }, { MetadataCredentialsProvider }] = await Promise.all([
    import('@ydbjs/core'),
    import('@ydbjs/query'),
    import('@ydbjs/auth/metadata'),
  ]);
  const driver = new Driver(connectionString, {
    credentialsProvider: new MetadataCredentialsProvider(),
  });
  try {
    await driver.ready(AbortSignal.timeout(DB_TIMEOUT_MS));
    return query(driver);
  } catch (error) {
    driver.close();
    throw error;
  }
}

async function activeRow(tx, key, now) {
  const [rows] = await tx`
    SELECT expires_ms, hit_count, owner_id, record_status
    FROM toropov_lead_state
    WHERE state_key = ${key} AND expires_ms > CAST(${BigInt(now)} AS Uint64);
  `;
  return rows[0];
}

function createYdbState(env) {
  let connection;
  const rateDenials = new Map();

  async function transaction(idempotent, operation) {
    connection ??= connect(env.LEAD_YDB_CONNECTION_STRING).catch((error) => {
      connection = undefined;
      throw error;
    });
    const sql = await connection;
    return sql.begin({ isolation: 'serializableReadWrite', idempotent, timeout: DB_TIMEOUT_MS }, operation);
  }

  return {
    async takeRate(key, limit, windowMs, now) {
      key = `rate:${key}`;
      const cached = rateDenials.get(key);
      if (cached?.limit === limit && cached.expires > now) {
        return Math.ceil((cached.expires - now) / 1000);
      }
      rateDenials.delete(key);

      // Do not retry an uncertain commit. An already-applied increment cannot be repeated safely.
      const deniedUntil = await transaction(false, async (tx) => {
        const row = await activeRow(tx, key, now);
        const hits = row?.hit_count ?? 0;
        const expires = row ? Number(row.expires_ms) : now + windowMs;
        if (hits >= limit) return expires;
        await tx`
          UPSERT INTO toropov_lead_state (state_key, expires_ms, hit_count)
          VALUES (${key}, Unwrap(CAST(${BigInt(expires)} AS Uint64)), ${hits + 1});
        `;
        return 0;
      });
      if (!deniedUntil) return 0;

      // Cache only committed denials, through the exact database window end.
      // Eviction causes another durable lookup but never grants an extra request.
      rateDenials.set(key, { limit, expires: deniedUntil });
      if (rateDenials.size > MAX_RATE_DENIALS) rateDenials.delete(rateDenials.keys().next().value);
      return Math.ceil((deniedUntil - now) / 1000);
    },

    async reserve(proofKey, phoneKey, owner, proofExpires, pendingExpires, now) {
      proofKey = `proof:${proofKey}`;
      phoneKey = `phone:${phoneKey}`;
      // Keep used proofs through operations that started just before their verification deadline.
      const proofStoredUntil = proofExpires + PROOF_STORAGE_GRACE_MS;
      return transaction(true, async (tx) => {
        const proof = await activeRow(tx, proofKey, now);
        // The same server attempt can recover its committed result after a lost commit response.
        // A fresh attempt always receives a fresh owner and cannot reuse this proof.
        if (proof) return proof.owner_id === owner ? proof.record_status : 'replay';

        const phone = await activeRow(tx, phoneKey, now);
        const outcome = phone ? (phone.record_status === 'sent' ? 'duplicate' : 'pending') : 'reserved';
        await tx`
          UPSERT INTO toropov_lead_state (state_key, expires_ms, owner_id, record_status)
          VALUES (${proofKey}, Unwrap(CAST(${BigInt(proofStoredUntil)} AS Uint64)), ${owner}, ${outcome});
        `;
        if (outcome === 'reserved') {
          await tx`
            UPSERT INTO toropov_lead_state (state_key, expires_ms, owner_id, record_status)
            VALUES (${phoneKey}, Unwrap(CAST(${BigInt(pendingExpires)} AS Uint64)), ${owner}, ${'pending'});
          `;
        }
        return outcome;
      });
    },

    async finish(phoneKey, owner, sentExpires) {
      const key = `phone:${phoneKey}`;
      await transaction(true, async (tx) => {
        if (sentExpires === null) {
          await tx`
            DELETE FROM toropov_lead_state
            WHERE state_key = ${key} AND owner_id = ${owner} AND record_status = ${'pending'};
          `;
          return;
        }
        await tx`
          UPDATE toropov_lead_state
          SET expires_ms = Unwrap(CAST(${BigInt(sentExpires)} AS Uint64)), record_status = ${'sent'}
          WHERE state_key = ${key} AND owner_id = ${owner} AND record_status = ${'pending'};
        `;
      });
    },
  };
}

module.exports = { createYdbState };
