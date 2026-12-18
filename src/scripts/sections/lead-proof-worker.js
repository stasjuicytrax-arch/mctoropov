import { solveLeadProof } from './lead-proof.js';

self.onmessage = async ({ data }) => {
  try {
    self.postMessage(await solveLeadProof(data));
  } catch {
    self.postMessage(null);
  }
};
