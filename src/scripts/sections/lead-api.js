import { solveLeadProof } from './lead-proof.js';

const ENDPOINT = import.meta.env.DEV
  ? '/api/lead'
  : import.meta.env.VITE_LEAD_ENDPOINT || 'https://functions.yandexcloud.net/d4ec413c5sfmj26pgrjv';
const PREFETCH_LIFETIME = 4 * 60_000;

async function postLead(body, timeout) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const data = await response.json();
    if (!response.ok || data.ok !== true) throw new Error(data.code || 'lead_request_failed');
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function solveInWorker(challenge) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./lead-proof-worker.js', import.meta.url), { type: 'module' });
    const finish = (result) => {
      clearTimeout(timer);
      worker.terminate();
      if (Number.isInteger(result)) resolve(result);
      else reject(new Error('proof_worker_failed'));
    };
    const timer = setTimeout(finish, 7_000);
    worker.addEventListener('message', ({ data }) => finish(data), { once: true });
    worker.addEventListener('error', () => finish(), { once: true });
    worker.postMessage(challenge);
  });
}

async function prepareProof() {
  const { challenge } = await postLead({ action: 'challenge' }, 8_000);
  if (!challenge || !/^[a-f0-9]{48}$/.test(challenge.nonce) || challenge.difficulty !== 13) {
    throw new Error('proof_invalid');
  }
  let counter;
  try {
    counter = await solveInWorker(challenge);
  } catch {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7_000);
    try {
      counter = await solveLeadProof(challenge, { signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }
  return { ...challenge, counter };
}

export function createLeadRequest() {
  let prefetched;
  function prefetch() {
    if (prefetched && performance.now() < prefetched.usableUntil) return;
    prefetched = {
      usableUntil: performance.now() + PREFETCH_LIFETIME,
      proof: prepareProof().catch(() => null),
    };
  }

  return {
    prefetch,
    async submit(body) {
      const preflight = prefetched;
      prefetched = undefined;
      const cached = preflight && performance.now() < preflight.usableUntil ? await preflight.proof : null;
      const proof = cached ?? await prepareProof();
      try {
        return await postLead({ ...body, proof }, 15_000);
      } catch (error) {
        if (error.message !== 'proof_expired') throw error;
        return postLead({ ...body, proof: await prepareProof() }, 15_000);
      }
    },
  };
}
