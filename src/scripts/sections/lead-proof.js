export async function solveLeadProof({ nonce, difficulty }, { signal } = {}) {
  const cutoff = 2 ** (16 - difficulty);
  const encoder = new TextEncoder();
  for (let counter = 0; counter < 2 ** 20; counter += 1) {
    signal?.throwIfAborted();
    const digest = await crypto.subtle.digest('SHA-256', encoder.encode(`${nonce}:${counter}`));
    if (new DataView(digest).getUint16(0) < cutoff) return counter;
  }
  throw new Error('proof_unsolved');
}
