/**
 * The stretching of a password in a worker, so the page stays responsive.
 * The password and the key pass from the page to here and back in memory.
 */
import * as kdf from './kdf.js';

self.onmessage = async ({ data: { id, job, args } }) => {
  try {
    self.postMessage({ id, value: await kdf[job](...args) });
  } catch (error) {
    self.postMessage({ id, error: error.message });
  }
};
